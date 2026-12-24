// Ground gallery: the same pictures of the ground every time, for before / after comparisons.
//
// Opens V2 in headless Chrome, stops the animation loop, locks the quality, and photographs every
// biome from fixed heights. The spots come from the world generator alone (the seed decides them), the
// sun height is fixed and the frames are stepped by hand, so two runs of the same code give the same
// pictures and a change of the ground shows up as nothing but the change.
//
// Usage:
//   node tools/ground-gallery.mjs [--url http://127.0.0.1:5241/v2/] [--backend webgpu|webgl] [--out <dir>]
//     [--seed GROUND-1] [--sun 13] [--quality high] [--biomes meadows,snow] [--views low,mid,high,down]
//     [--width 1600] [--height 900] [--time-frames 60] [--browser <path>]
//
// Without --url it starts its own Vite dev server on a free port (never the player's 5199). The page
// needs the dev hooks: a dev server, or a build opened with ?debug=1.
//
// Views (metres above the ground, pitch in degrees): low 4 m / -5, mid 60 m / -16, high 420 m / -26,
// down 140 m / -70. Output: <biome>-<view>.jpg, plus gallery.json with the spots, the frame cost of
// every picture (--time-frames renders of the still view, waited for on the GPU) and the console.
//
// Exit code: 0 when every picture was taken and the console stayed free of errors and warnings, 1
// otherwise, 2 when the run itself could not complete.
import puppeteer from 'puppeteer-core';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBrowser } from './browser.mjs';
import { findFreePort } from './ports.mjs';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const READY_TIMEOUT_MS = 180000;
const SETTLE_TIMEOUT_MS = 90000;
const CLOSE_TIMEOUT_MS = 10000;
const BIOMES = Object.freeze(['meadows', 'pine', 'snow', 'dunes', 'archipelago']);
const VIEWS = Object.freeze({
  low: Object.freeze({ height: 4, pitch: -5 }),
  mid: Object.freeze({ height: 60, pitch: -16 }),
  high: Object.freeze({ height: 420, pitch: -26 }),
  down: Object.freeze({ height: 140, pitch: -70 }),
});

const sleep = (ms) => new Promise((resolveSleep) => { setTimeout(resolveSleep, ms); });

function parseArgs(argv) {
  const options = {
    url: null, backend: 'webgpu', out: join(tmpdir(), 'driftwing-ground-gallery'), seed: 'GROUND-1', sun: 13, quality: 'high',
    biomes: BIOMES, views: Object.keys(VIEWS), width: 1600, height: 900, timeFrames: 60, browser: null,
  };
  for (let index = 2; index < argv.length; index += 1) {
    const flag = argv[index];
    const next = () => {
      const value = argv[++index];
      if (value === undefined) throw new Error(`${flag} needs a value`);
      return value;
    };
    switch (flag) {
      case '--url': options.url = next(); break;
      case '--backend': options.backend = next(); break;
      case '--out': options.out = resolve(next()); break;
      case '--seed': options.seed = next(); break;
      case '--sun': options.sun = Number(next()); break;
      case '--quality': options.quality = next(); break;
      case '--biomes': options.biomes = next().split(','); break;
      case '--views': options.views = next().split(','); break;
      case '--width': options.width = Number(next()); break;
      case '--height': options.height = Number(next()); break;
      case '--time-frames': options.timeFrames = Number(next()); break;
      case '--browser': options.browser = next(); break;
      default: throw new Error(`Unknown flag ${flag}`);
    }
  }
  for (const biome of options.biomes) if (!BIOMES.includes(biome)) throw new Error(`--biomes: "${biome}" is not one of ${BIOMES.join(', ')}`);
  for (const view of options.views) if (!VIEWS[view]) throw new Error(`--views: "${view}" is not one of ${Object.keys(VIEWS).join(', ')}`);
  if (!['webgpu', 'webgl'].includes(options.backend)) throw new Error('--backend must be webgpu or webgl');
  if (!Number.isFinite(options.sun)) throw new Error('--sun must be an elevation in degrees');
  return options;
}

/** In the page: freezes the game, hides the interface, locks the quality and installs window.__gallery. */
function installGallery({ quality, sun }) {
  const game = window.DRIFTWING;
  if (!game.debug) throw new Error('ground-gallery needs the dev hooks (a dev server, or a build with ?debug=1)');
  const { ctx, state } = game;
  const canvas = ctx.renderer.domElement;
  for (const element of document.body.querySelectorAll('*')) {
    if (element !== canvas && !element.contains(canvas)) element.style.visibility = 'hidden';
  }
  ctx.settings.set('dynamicResolution', false);
  ctx.settings.set('quality', quality);
  game.debug.pauseLoop();
  state.paused = true;
  const world = ctx.world;
  const RADIANS = Math.PI / 180;

  /** The biome's spot: open ground in the heart of the biome with the most relief around it. */
  function findSpot(biome) {
    const near = world.findNearest(0, 0, biome, 40000);
    if (near === null) throw new Error(`no ${biome} within 40 km on this seed`);
    let best = null;
    for (let ring = 0; ring < 9; ring++) {
      const samples = ring === 0 ? 1 : 10;
      for (let sample = 0; sample < samples; sample++) {
        const angle = (sample / samples) * Math.PI * 2 + ring;
        const x = near.x + Math.cos(angle) * ring * 260;
        const z = near.z + Math.sin(angle) * ring * 260;
        const height = world.groundHeight(x, z);
        const purity = world.biomeAt(x, z).key === biome ? Math.max(...world.biomeAt(x, z).weights) : 0;
        let low = height;
        let high = height;
        let land = 0;
        for (let probe = 0; probe < 8; probe++) {
          const at = world.groundHeight(x + Math.cos(probe * 0.785) * 420, z + Math.sin(probe * 0.785) * 420);
          low = Math.min(low, at);
          high = Math.max(high, at);
          if (at > world.WATER_LEVEL + 2) land++;
        }
        const wanted = biome === 'archipelago' ? 5 : 8;
        const score = purity * 200 + Math.min(high - low, 260) * 0.5 - Math.abs(land - wanted) * 40 + (height > world.WATER_LEVEL + 3 ? 60 : -400);
        if (best === null || score > best.score) best = { x, z, score };
      }
    }
    return best;
  }

  /** The heading with the most to see that nothing close blocks, away from straight into the sun. */
  function findHeading(spot, eye, pitch, sunHeading) {
    let best = { heading: 0, score: -Infinity };
    for (let heading = 0; heading < 360; heading += 15) {
      const forwardX = Math.sin(heading * RADIANS);
      const forwardZ = -Math.cos(heading * RADIANS);
      let score = 0;
      let blocked = 0;
      for (const distance of [8, 16, 30, 60, 120, 240, 480, 900]) {
        const ground = world.groundHeight(spot.x + forwardX * distance, spot.z + forwardZ * distance);
        const sight = eye + Math.tan(pitch * RADIANS) * distance;
        if (distance <= 60 && ground > sight - 0.5) blocked++;
        score += ground > world.WATER_LEVEL ? 6 : 0;
        score += Math.min(Math.abs(ground - (eye - 30)), 200) * 0.03;
      }
      const offSun = Math.abs(((heading - sunHeading + 540) % 360) - 180);
      score -= blocked * 60 + Math.abs(offSun - 75) * 0.12;
      if (score > best.score) best = { heading, score };
    }
    return best.heading;
  }

  const spots = new Map();
  window.__gallery = {
    /** Moves the frozen game to a picture's spot; the camera itself is set by frame(). */
    aim(biome, view) {
      if (!spots.has(biome)) spots.set(biome, findSpot(biome));
      const spot = spots.get(biome);
      ctx.systems.sky.setDayTime(ctx.util.dayTimeForSunElevation(sun, true), { transition: 0 });
      const sunDirection = ctx.uniforms.sunDirection.value;
      const sunHeading = (Math.atan2(sunDirection.x, -sunDirection.z) / RADIANS + 360) % 360;
      const ground = Math.max(world.groundHeight(spot.x, spot.z), world.WATER_LEVEL);
      const eye = ground + view.height;
      const heading = findHeading(spot, eye, view.pitch, sunHeading);
      this.pose = { x: spot.x, y: eye, z: spot.z, heading, pitch: view.pitch };
      // The craft waits behind and above the camera, out of the picture.
      const back = 45;
      ctx.systems.flight.resetTo({
        x: spot.x - Math.sin(heading * RADIANS) * back, y: eye + 60, z: spot.z + Math.cos(heading * RADIANS) * back, heading,
      });
      state.time.elapsed = 30;
      ctx.uniforms.time.value = 30;
      return this.pose;
    },
    /** Steps frames and says what the terrain still has to do. */
    settle(frames) {
      game.debug.stepFrames(frames);
      const stats = ctx.systems.terrain.getStats();
      return { pending: stats.pending, inFlight: stats.inFlight, fading: stats.fading, chunks: stats.chunks };
    },
    render() {
      const { camera } = ctx;
      const { pose } = this;
      camera.position.set(pose.x, pose.y, pose.z);
      camera.rotation.set(pose.pitch * RADIANS, -pose.heading * RADIANS, 0, 'YXZ');
      camera.fov = 60;
      camera.near = 0.5;
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld(true);
      ctx.systems.sky.update(0, 0);
      if (ctx.post) ctx.post.pipeline.render();
      else ctx.renderer.render(ctx.scene, camera);
    },
    /** Average ms per render of the still picture, the GPU's work included. */
    async measure(frames) {
      const { backend } = ctx.renderer;
      const flush = async () => {
        if (backend.isWebGPUBackend) {
          await backend.device.queue.onSubmittedWorkDone();
          return;
        }
        const pixel = new Uint8Array(4);
        backend.gl.readPixels(0, 0, 1, 1, backend.gl.RGBA, backend.gl.UNSIGNED_BYTE, pixel);
      };
      this.render();
      await flush();
      const started = performance.now();
      for (let index = 0; index < frames; index++) this.render();
      await flush();
      return Math.round(((performance.now() - started) / frames) * 100) / 100;
    },
  };
  return { quality: ctx.quality.name, backend: game.backend, seed: game.seed };
}

async function startServer() {
  const { createServer } = await import('vite');
  const port = await findFreePort();
  const server = await createServer({ root: PROJECT_ROOT, logLevel: 'error', server: { host: '127.0.0.1', port, strictPort: true, open: false } });
  await server.listen();
  return { server, url: `http://127.0.0.1:${port}/v2/` };
}

async function closeBrowser(browser) {
  const closed = await Promise.race([browser.close().then(() => true), sleep(CLOSE_TIMEOUT_MS).then(() => false)]);
  if (closed) return;
  const child = browser.process();
  if (child && child.exitCode === null) child.kill('SIGKILL');
}

/** Chrome can hold its profile for a moment after closing on Windows; a leftover folder never fails the run. */
function removeProfile(profileDir) {
  try {
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    process.stderr.write(`ground-gallery: could not remove temporary profile ${profileDir}: ${error.message}\n`);
  }
}

async function settleTerrain(page) {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  let calm = 0;
  let stats = null;
  while (Date.now() < deadline) {
    stats = await page.evaluate(() => window.__gallery.settle(4));
    calm = stats.pending === 0 && stats.inFlight === 0 && stats.fading === 0 ? calm + 1 : 0;
    if (calm >= 3) break;
    await sleep(60);
  }
  if (calm < 3) throw new Error(`the terrain did not settle within ${SETTLE_TIMEOUT_MS / 1000} s: ${JSON.stringify(stats)}`);
  // Vegetation grows in over 0.9 s of frame time after its chunk arrives.
  await page.evaluate(() => window.__gallery.settle(60));
}

async function main() {
  const options = parseArgs(process.argv);
  mkdirSync(options.out, { recursive: true });
  const started = Date.now();
  const say = (text) => process.stdout.write(`ground-gallery: [${Math.round((Date.now() - started) / 1000)} s] ${text}\n`);
  const own = options.url ? null : await startServer();
  const url = new URL(options.url ?? own.url);
  url.searchParams.set('seed', options.seed);
  url.searchParams.set('debug', '1');
  if (options.backend === 'webgl') url.searchParams.set('renderer', 'webgl');

  const profileDir = join(tmpdir(), `driftwing-gallery-${process.pid}`);
  const report = { url: url.href, options, game: null, pictures: [], errors: [], warnings: [] };
  const browser = await puppeteer.launch({
    executablePath: findBrowser(options.browser),
    headless: true,
    userDataDir: profileDir,
    protocolTimeout: READY_TIMEOUT_MS,
    args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--enable-gpu', '--mute-audio', '--no-first-run', '--no-default-browser-check', `--window-size=${options.width},${options.height}`],
    defaultViewport: { width: options.width, height: options.height, deviceScaleFactor: 1 },
  });
  try {
    const page = await browser.newPage();
    page.on('console', (message) => {
      const type = message.type();
      if (type === 'error' || type === 'assert') report.errors.push(message.text());
      else if (type === 'warn' || type === 'warning') report.warnings.push(message.text());
    });
    page.on('pageerror', (error) => report.errors.push(`pageerror: ${error.message}`));
    await page.goto(url.href, { waitUntil: 'load', timeout: READY_TIMEOUT_MS });
    await page.waitForFunction('window.DRIFTWING && window.DRIFTWING.ready === true', { timeout: READY_TIMEOUT_MS, polling: 250 });
    say('the game is ready');
    report.game = await page.evaluate(installGallery, { quality: options.quality, sun: options.sun });
    for (const biome of options.biomes) {
      for (const viewName of options.views) {
        const pose = await page.evaluate((name, view) => window.__gallery.aim(name, view), biome, VIEWS[viewName]);
        await settleTerrain(page);
        const frameMs = await page.evaluate((frames) => window.__gallery.measure(frames), options.timeFrames);
        const file = join(options.out, `${biome}-${viewName}.jpg`);
        await page.evaluate(() => window.__gallery.render());
        await page.screenshot({ path: file, type: 'jpeg', quality: 92 });
        report.pictures.push({ biome, view: viewName, pose, frameMs, file });
        say(`${biome}-${viewName}: ${frameMs} ms a frame`);
      }
    }
  } finally {
    await closeBrowser(browser);
    if (own) await own.server.close();
    removeProfile(profileDir);
  }
  const wanted = options.biomes.length * options.views.length;
  report.passed = report.pictures.length === wanted && report.errors.length === 0 && report.warnings.length === 0;
  writeFileSync(join(options.out, 'gallery.json'), JSON.stringify(report, null, 2));
  say(`${report.pictures.length}/${wanted} pictures, ${report.errors.length} errors, ${report.warnings.length} warnings, ${report.passed ? 'PASS' : 'FAIL'}`);
  process.exitCode = report.passed ? 0 : 1;
}

main().catch((error) => {
  process.stderr.write(`ground-gallery failed to run: ${error.stack ?? error}\n`);
  process.exit(2);
});

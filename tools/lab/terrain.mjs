// Terrain lab: runs site placement (src/world/placement.js), the terrain stamps (src/world/stamps.js),
// worldgen and the chunk builder headless in node, with the fixture site presets of
// src/dev/terrainFixtures.js (one per stamp type), and checks Milestone A.
//
// Tests:
//   phase1        with no site presets (an empty preset list, so no stamps) the world is bit-identical
//                 to Phase 1: 20,000 heights and 20,000 collision heights per seed, every LOD mesh of
//                 five chunks per seed (positions, normals, colours) and their vegetation scatter hash to
//                 the digests recorded from the Phase 1 code (tag v2-structure, before any Phase 2
//                 change), on three seeds. With the real preset list (src/spawns/presets/index.js),
//                 whose site presets stamp the terrain since Milestone E (the rope bridge's gorge), the
//                 stamps are the only change: the same 20,000 heights and collision heights equal Phase
//                 1's exactly wherever no real stamp's bounds reach, and the stamped points differ
//   validation    the fixtures validate; a broken preset throws an error naming the preset and field
//   placement     per seed, every site passes its own filters again when re-checked here (dominant biome
//                 through worldgen.biomeAt, the terrain's own biome function; surface; relief), sites of
//                 one preset keep minSpacing, ids are unique, and every stamp type is placed
//   determinism   the same seed twice, the second world asked in the reverse order (far cells first),
//                 gives the same site list, site-list hash and stamped heights; the options the terrain
//                 worker receives (structured-cloned) build bit-identical chunk meshes; other seeds
//                 give other site lists
//   shapes        the crater is lower than its rim and the cone stands above its base; the canyon
//                 floor lies below its walls, only runs downhill and is as long as its spec says (a slot
//                 canyon 2-4 km, a lava channel or a fissure's crack under 1.5 km); the
//                 cliff drops; the gorge floor lies below its rims and the bridge pads are level; the
//                 airfield strip is flat (heightAt and groundHeight); the islet stands above the sea
//   falloff       outside its bounds a stamp changes nothing (exactly the unstamped height), and lines
//                 crossing every stamp at 0.5 m steps show no discontinuity (every steep step, refined
//                 tenfold, must spread its change instead of keeping it in one sub-step)
//   paint         the stamp paint at each type's characteristic place (ash, wet rock, tarmac, riverbed,
//                 basalt) and the face colours there differ from the unstamped world's
//   seams         near every stamp type, for every pair of LODs (0-3) of neighbouring chunks built by the
//                 chunk builder: shared edge vertices agree, skirts hang from the surface edge and cover
//                 every T-junction gap (no cracks). Every pair on edges a stamp touches; on untouched
//                 Phase 1 edges the pairs the ring layout makes (LODs at most one apart)
//   collision     groundHeight against the rendered LOD0 mesh (its own triangles) near every stamp
//                 type: within 0.5 m
//   near          placement.near (the lava rivers by a volcano): its validation, every lava site within
//                 reach of a placed volcano, none without the volcano preset, the same in any query order
//                 (and in the real-preset placement checks: every near site has its near site in reach)
//   real          the real presets' stamps (Milestone E onward): placement filters, determinism (the
//                 site-list hash twice and worker-cloned options), and around the nearest sites of every
//                 stamped real preset the shapes, falloff, paint, seams and collision checks above
//   phase3        the real presets (no waters, no overlays) build the Phase 2 world bit for bit: meshes of
//                 every LOD, colours, scatter and the site-list hash, against digests recorded from the
//                 Phase 2 code (commit f4c2a50)
//   overlays      on the water and overlay fixtures (src/dev/waterFixtures.js): overlays change no
//                 placement and never a height (heightAt and groundHeight bit-identical with and without
//                 them), colours and scatter change only inside them, every species 6-12 grows in its
//                 overlay and none outside, resolution is deterministic (a worker-cloned world asked in
//                 the reverse order), the site-list hash covers them, and the chunk `overlay` attribute
//                 is bit-identical on both threads and carries every kind
//   water stamps  the basin, crater and terraces stamps (and the flatten strip a film lies on): shapes
//                 (each bowl holds its water: the ground along its outline stands above its level),
//                 falloff, paint, seams and collision, as for the Phase 2 stamps
//   benchmark     heightAt and groundHeight on fixed point sets with no stamps nearby and with stamps
//                 dense nearby, against the Phase 1 baseline measured from the same code with stamps
//                 disabled (the empty preset list): within 10 %. After a JIT warmup, each slice of
//                 800 points (about a millisecond) is timed 31 times per side, alternating which side runs first; each
//                 side's cost is the sum of its fastest pass per slice (the passes least disturbed by
//                 other programs on a shared machine), and the median pass ratio is printed as well
//
// Usage: node tools/lab/terrain.mjs [--verbose]
// Prints one line per check and exits non-zero if any check fails.
import { createHash } from 'node:crypto';
import { CONFIG, WORLD_OPTIONS } from '../../src/core/config.js';
import { createWorldGen } from '../../src/world/worldgen.js';
import { FLOWER_COVERAGE } from '../../src/world/groundBlend.js';
import { createLegacyChunkBuilder } from '../../src/dev/legacyChunkMesh.js';
import { chunkMeshBytes, chunkMeshViews, edgeVertex } from '../../src/world/chunkMeshLayout.js';
import { createChunkBuilder } from '../../src/world/chunkBuilder.js';
import { hashSiteList, validateSitePreset } from '../../src/world/placement.js';
import { STAMP_TYPES, stampReach } from '../../src/world/stamps.js';
import { PRESETS } from '../../src/spawns/presets/index.js';
import { FIXTURE_STAMP_TYPE, TERRAIN_FIXTURES } from '../../src/dev/terrainFixtures.js';
import { WATER_FIXTURES } from '../../src/dev/waterFixtures.js';
import { overlayHashLine, stripeAt, sweepPhase, OVERLAY_SWEEP_WEIGHT_MAX } from '../../src/world/overlays.js';
import { waterOutlineContains } from '../../src/world/waters.js';
import {
  buildChunkMesh, checkSeam, checkSkirtAttachment, compareMeshBuffers, drainSteps, extractEdges, meshHeightAt, seamPairApplies, terrainBuilderConfig,
} from '../../src/dev/terrainChecks.js';

const VERBOSE = process.argv.includes('--verbose');
for (const flag of process.argv.slice(2)) {
  if (flag !== '--verbose') throw new Error(`Unknown flag ${flag}`);
}

const SEEDS = ['DRIFTWING', 'HARNESS-1', 'P2-TERRAIN'];
/**
 * Further seeds the real-preset checks look on when a site preset is placed on none of the seeds
 * above within the search radius: with all 100 presets, TERRAIN-REAL-3 places the tidal bore and the
 * cave tunnel within 30 km, P3-B5-22 the flamingo lake and SOAK-3 the sleeping giant.
 */
const REAL_SITE_SEEDS = Object.freeze(['TERRAIN-REAL-3', 'P3-B5-22', 'SOAK-3']);
/** The seed the stamp checks run on (every stamp type lies within 13 km of its origin). */
const STAMP_SEED = 'P2-TERRAIN';
const SEARCH_RADIUS = 30000;
/** Stamp checks run on this many sites of each fixture (nearest first). */
const SITES_PER_TYPE = 2;
const WATER = CONFIG.WATER_LEVEL;
/**
 * The Phase 1 world: no site presets, so no stamps (Phase 2 changes nothing else in worldgen). The
 * Phase 1 digests, the paint check's unstamped colours and the benchmark baseline use it.
 */
const PHASE1_OPTIONS = Object.freeze({ ...WORLD_OPTIONS, presets: [] });
/** Digests of the Phase 1 world (tag v2-structure code), recorded with phase1Digest() below. */
const PHASE1_DIGESTS = Object.freeze({
  DRIFTWING: {
    heights: '0030fc223da603cf68d934360ff17ee5d90dbd39609343f27661dd8448e2be75',
    ground: 'fb4ca17ea8582cb5005008f6bad62cfec537c6e016a37c01e84fa30ae8306038',
    meshes: '6ed5b1611e59c76e07139c9071ff2f3f8bdffd390893c65d37c71251a024d76a',
  },
  'HARNESS-1': {
    heights: '23e937d6eb76c12d77d9054600cc6668377639a4bb11f7a176af0009701ee74b',
    ground: '68265829dd0677e832ce6d0cbf1e22289def49d27516b56411c6d35c912fd68e',
    meshes: '36ced5da362098cb79a9a3d9344c078c41588e998a2d60f817b5afebb471809c',
  },
  'P2-TERRAIN': {
    heights: '637c30c25ede7f916e2f85cc1f430380afa83218a3244bddd1598f63f65af21c',
    ground: '38f15b74faa27f597adeb125f9f0b5af66effc25dfb2482e95905a4f868a3bca',
    meshes: '317c9f84e9424a1bd449b84cd12c1c6da40055ecef31ce9ce416e5fe7907c1b5',
  },
});
const COLLISION_LIMIT_M = 0.5;
const COST_LIMIT = 1.1;
const BENCH_PASSES = 31;
const BENCH_WARMUP = 4;
/** Points per timed pass: short passes (a few ms) so some of them run undisturbed on a loaded machine. */
const BENCH_SLICE = 800;
/**
 * Discontinuity test: every 0.5 m step that changes the height by more than STEEP_STEP_M is sampled
 * again in 10 sub-steps. A continuous surface, however steep, then changes about 10 times less per
 * sub-step; a jump does not. A sub-step keeping more than JUMP_SHARE of the step's change is a jump.
 * The Phase 1 surface has small jumps of its own (a biome whose weight crosses the 0.003 cut-off in
 * worldgen's baseHeight), which a stamp carries along: a step where the UNSTAMPED height jumps as well
 * is counted as a Phase 1 jump, not a stamp one.
 */
const STEEP_STEP_M = 2;
const JUMP_SHARE = 0.35;
const BUILDER_CONFIG = terrainBuilderConfig(CONFIG);
const CHUNK = CONFIG.CHUNK_SIZE;

const results = [];
function check(test, name, pass, detail = '') {
  results.push({ test, name, pass: Boolean(pass), detail });
}
function round(value, digits = 3) {
  return Number.isFinite(value) ? Number(value.toFixed(digits)) : value;
}
function mulberry32(state) {
  let a = state | 0;
  return function next() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function fixtureWorld(seed) {
  return createWorldGen(seed, { ...WORLD_OPTIONS, presets: TERRAIN_FIXTURES });
}

function legacyMeshViews(builder, lod) {
  const count = builder.vertexCount(lod);
  return {
    positions: new Float32Array(count * 3), normals: new Float32Array(count * 3),
    colors: new Float32Array(count * 3), overlays: new Float32Array(count * 4),
  };
}

// ---- phase1 ------------------------------------------------------------------------------------------
/** The 20,000 fixed sample points of the phase1 digests: [x, z] for heights (collision at +1.37, -2.11). */
const PHASE1_POINTS = (() => {
  const random = mulberry32(12345);
  const points = new Float64Array(40000);
  for (let index = 0; index < 20000; index++) {
    points[index * 2] = (random() - 0.5) * 120000;
    points[index * 2 + 1] = (random() - 0.5) * 120000;
  }
  return points;
})();

/** Heights, collision heights, meshes of every LOD and scatter of one world, hashed (sha256 hex). */
function phase1Digest(world) {
  const heights = new Float64Array(20000);
  const ground = new Float64Array(20000);
  for (let index = 0; index < 20000; index++) {
    const x = PHASE1_POINTS[index * 2];
    const z = PHASE1_POINTS[index * 2 + 1];
    heights[index] = world.heightAt(x, z);
    ground[index] = world.groundHeight(x + 1.37, z - 2.11);
  }
  const hash = (array) => createHash('sha256').update(Buffer.from(array.buffer, array.byteOffset, array.byteLength)).digest('hex');
  const builder = createLegacyChunkBuilder(world, BUILDER_CONFIG);
  const meshHash = createHash('sha256');
  for (const [cx, cz] of [[0, 0], [3, -2], [-7, 5], [40, 11], [-23, -31]]) {
    for (let lod = 0; lod < 4; lod++) {
      const floats = builder.vertexCount(lod) * 3;
      const output = { positions: new Float32Array(floats), normals: new Float32Array(floats), colors: new Float32Array(floats), minY: 0, maxY: 0, vertexCount: 0 };
      drainSteps(builder.buildMesh({ cx, cz, lod }, output));
      meshHash.update(Buffer.from(output.positions.buffer)).update(Buffer.from(output.normals.buffer)).update(Buffer.from(output.colors.buffer));
      meshHash.update(`${output.minY},${output.maxY},${output.vertexCount}`);
    }
    meshHash.update(Buffer.from(world.scatterChunk(cx, cz, 1).buffer));
  }
  return { heights: hash(heights), ground: hash(ground), meshes: meshHash.digest('hex') };
}

/** Whether (x, z) lies inside the bounds of any stamp of world (its stamp spatial hash cell). */
function insideStamp(world, x, z) {
  for (const stamp of world.stampsInCell(Math.floor(x / 2000), Math.floor(z / 2000))) {
    if (x >= stamp.minX && x <= stamp.maxX && z >= stamp.minZ && z <= stamp.maxZ) return true;
  }
  return false;
}

function testPhase1() {
  for (const seed of SEEDS) {
    const world = createWorldGen(seed, PHASE1_OPTIONS);
    const digest = phase1Digest(world);
    const golden = PHASE1_DIGESTS[seed];
    check('phase1', `${seed}: no site presets: 20,000 heights bit-identical to Phase 1`, digest.heights === golden.heights, digest.heights.slice(0, 16));
    check('phase1', `${seed}: no site presets: 20,000 collision heights bit-identical to Phase 1`, digest.ground === golden.ground, digest.ground.slice(0, 16));
    check('phase1', `${seed}: no site presets: meshes of every LOD and the scatter bit-identical to Phase 1`, digest.meshes === golden.meshes, digest.meshes.slice(0, 16));
  }
  const stampedPresets = PRESETS.filter((preset) => preset.kind === 'site' && (preset.stamps ?? []).length > 0).map((preset) => preset.id);
  for (const seed of SEEDS) {
    const real = createWorldGen(seed, WORLD_OPTIONS);
    const phase1 = createWorldGen(seed, PHASE1_OPTIONS);
    let outside = 0;
    let inside = 0;
    let changedInside = 0;
    let mismatches = 0;
    for (let index = 0; index < 20000; index++) {
      const x = PHASE1_POINTS[index * 2];
      const z = PHASE1_POINTS[index * 2 + 1];
      for (const [px, pz, sample] of [[x, z, 'heightAt'], [x + 1.37, z - 2.11, 'groundHeight']]) {
        const same = real[sample](px, pz) === phase1[sample](px, pz);
        if (insideStamp(real, px, pz)) {
          inside++;
          if (!same) changedInside++;
        } else {
          outside++;
          if (!same) mismatches++;
        }
      }
    }
    check('phase1', `${seed}: real presets (stamped: ${stampedPresets.join(', ') || 'none'}): heights and collision heights outside every stamp equal Phase 1`, mismatches === 0 && outside > 0,
      `${outside} samples outside stamps (${mismatches} differ); ${inside} inside stamp bounds, ${changedInside} of them changed by a stamp`);
  }
}

// ---- validation ----------------------------------------------------------------------------------------
function expectThrow(label, build, fragments) {
  try {
    build();
    check('validation', label, false, 'no error was thrown');
  } catch (error) {
    const message = String(error && error.message);
    check('validation', label, fragments.every((fragment) => message.includes(fragment)), message);
  }
}

function testValidation() {
  for (const preset of TERRAIN_FIXTURES) {
    let problem = '';
    try {
      validateSitePreset(preset);
    } catch (error) {
      problem = error.message;
    }
    check('validation', `fixture ${preset.id} validates`, problem === '', problem);
  }
  const volcano = TERRAIN_FIXTURES[0];
  expectThrow('a chance above 1 names the preset and placement.chance', () => createWorldGen('X', { ...WORLD_OPTIONS, presets: [{ ...volcano, placement: { ...volcano.placement, chance: 2 } }] }), ['fixtureVolcano', 'placement.chance']);
  expectThrow('an unknown biome names the field', () => createWorldGen('X', { ...WORLD_OPTIONS, presets: [{ ...volcano, placement: { ...volcano.placement, biomes: ['jungle'] } }] }), ['fixtureVolcano', 'placement.biomes', 'jungle']);
  expectThrow('an unknown stamp type names stamps[0].type', () => createWorldGen('X', { ...WORLD_OPTIONS, presets: [{ ...volcano, stamps: [{ type: 'meteorCrater' }] }] }), ['fixtureVolcano', 'stamps[0].type']);
  expectThrow('a water body on a stamp that cannot hold one names waters[0].stamp', () => createWorldGen('X', { ...WORLD_OPTIONS, presets: [{ ...volcano, waters: [{ kind: 'lake', stamp: 0, level: { mode: 'basin', fill: 0.5 } }] }] }), ['fixtureVolcano', 'waters[0].stamp', 'cone']);
  expectThrow('an unknown overlay palette names overlays[0].palette', () => createWorldGen('X', { ...WORLD_OPTIONS, presets: [{ ...volcano, overlays: [{ shape: { kind: 'disc', radius: 500, falloff: 100 }, palette: 'neon' }] }] }), ['fixtureVolcano', 'overlays[0].palette', 'neon']);
  expectThrow('an unknown species names overlays[0].vegetation.species', () => createWorldGen('X', { ...WORLD_OPTIONS, presets: [{ ...volcano, overlays: [{ shape: { kind: 'disc', radius: 500, falloff: 100 }, vegetation: { species: ['oak'], density: 0.5, mode: 'add' } }] }] }), ['overlays[0].vegetation.species', 'oak']);
  const nearFixture = (id, near) => ({ ...volcano, id, placement: { ...volcano.placement, near } });
  expectThrow('placement.near without a radius names the field', () => createWorldGen('X', { ...WORLD_OPTIONS, presets: [volcano, nearFixture('nearLava', { presets: ['fixtureVolcano'] })] }), ['nearLava', 'placement.near.radius']);
  expectThrow('placement.near naming the preset itself is refused', () => createWorldGen('X', { ...WORLD_OPTIONS, presets: [nearFixture('nearLava', { presets: ['nearLava'], radius: 5000 })] }), ['nearLava', 'placement.near.presets', 'itself']);
  expectThrow('a placement.near chain is refused (rule 8 never recurses)', () => createWorldGen('X', { ...WORLD_OPTIONS, presets: [nearFixture('nearA', { presets: ['nearB'], radius: 5000 }), nearFixture('nearB', { presets: ['fixtureVolcano'], radius: 5000 }), volcano] }), ['nearA', 'nearB', 'near of its own']);
  for (const preset of WATER_FIXTURES) {
    let problem = '';
    try {
      validateSitePreset(preset);
    } catch (error) {
      problem = error.message;
    }
    check('validation', `fixture ${preset.id} validates`, problem === '', problem);
  }
  expectThrow('a descending size range names the field', () => createWorldGen('X', { ...WORLD_OPTIONS, presets: [{ ...volcano, stamps: [{ type: 'cone', radius: [900, 500] }] }] }), ['fixtureVolcano', 'stamps[0].radius']);
  expectThrow('an unknown paint names the field', () => createWorldGen('X', { ...WORLD_OPTIONS, presets: [{ ...volcano, stamps: [{ type: 'cone', paint: 'lava' }] }] }), ['stamps[0].paint', 'lava']);
}

// ---- placement ----------------------------------------------------------------------------------------------
function surfaceOk(world, site, preset) {
  const surface = preset.placement.surface ?? 'any';
  if (surface === 'any') return true;
  const reach = Math.max(...(preset.stamps ?? []).map(stampReach), 0);
  const radius = Math.min(Math.max(reach * 0.5, 200), 1200);
  const centre = world.unstampedHeightAt(site.x, site.z);
  let land = 0;
  let water = 0;
  for (let index = 0; index < 8; index++) {
    const angle = (index / 8) * Math.PI * 2;
    const height = world.unstampedHeightAt(site.x + Math.sin(angle) * radius, site.z - Math.cos(angle) * radius);
    if (height > WATER + 1) land++;
    else if (height < WATER - 2) water++;
  }
  if (surface === 'land') return centre > WATER + 3 && land === 8;
  if (surface === 'water') return centre < WATER - 6 && water === 8;
  return centre > WATER - 10 && centre < WATER + 14 && land >= 2 && water >= 2;
}

/**
 * Placement checks over the presets' worlds (the fixtures by default; testRealPresets passes the real
 * list, its world and a label that prefixes each check).
 */
function testPlacement(presets = TERRAIN_FIXTURES, worldFor = fixtureWorld, label = '') {
  const presetsById = new Map(presets.map((preset) => [preset.id, preset]));
  const typesPlaced = new Set();
  for (const seed of SEEDS) {
    const world = worldFor(seed);
    const sites = world.sitesNear(0, 0, SEARCH_RADIUS);
    const ids = new Set(sites.map((site) => site.id));
    check('placement', `${label}${seed}: ${sites.length} sites within ${SEARCH_RADIUS / 1000} km, ids unique`, ids.size === sites.length && sites.length > 0, `${sites.length} sites`);
    let biomeFailures = 0;
    let surfaceFailures = 0;
    let terrainFailures = 0;
    let groundFailures = 0;
    for (const site of sites) {
      const preset = presetsById.get(site.presetId);
      const biome = world.biomeAt(site.x, site.z).key;
      if (site.biome !== biome || (preset.placement.biomes && !preset.placement.biomes.includes(biome))) biomeFailures++;
      if (!surfaceOk(world, site, preset)) surfaceFailures++;
      const terrain = preset.placement.terrain ?? {};
      if ((Number.isFinite(terrain.minHeight) && site.groundY < terrain.minHeight) || (Number.isFinite(terrain.maxHeight) && site.groundY > terrain.maxHeight)) terrainFailures++;
      if (site.groundY !== world.unstampedHeightAt(site.x, site.z)) groundFailures++;
      for (const stamp of site.stamps) typesPlaced.add(stamp.type);
    }
    check('placement', `${label}${seed}: every site's dominant biome (worldgen.biomeAt) is one its preset allows`, biomeFailures === 0, `${biomeFailures} failures`);
    check('placement', `${label}${seed}: every site's surface matches its preset`, surfaceFailures === 0, `${surfaceFailures} failures`);
    check('placement', `${label}${seed}: every site's height is inside its preset's band`, terrainFailures === 0, `${terrainFailures} failures`);
    check('placement', `${label}${seed}: groundY is the unstamped height at the site`, groundFailures === 0, `${groundFailures} failures`);
    let spacingFailures = 0;
    let closest = Infinity;
    for (const first of sites) {
      for (const second of sites) {
        if (first === second || first.presetId !== second.presetId) continue;
        const distance = Math.hypot(first.x - second.x, first.z - second.z);
        closest = Math.min(closest, distance / presetsById.get(first.presetId).placement.minSpacing);
        if (distance < presetsById.get(first.presetId).placement.minSpacing) spacingFailures++;
      }
    }
    check('placement', `${label}${seed}: sites of one preset keep minSpacing`, spacingFailures === 0, `closest pair at ${round(closest, 2)} x minSpacing`);
    let landmarkFailures = 0;
    for (const site of sites) {
      for (const landmark of world.landmarkSitesNear(site.x, site.z, 6000)) {
        for (const stamp of site.stamps) {
          const inside = landmark.x >= stamp.minX && landmark.x <= stamp.maxX && landmark.z >= stamp.minZ && landmark.z <= stamp.maxZ;
          if (inside && world.heightAt(landmark.x, landmark.z) !== world.unstampedHeightAt(landmark.x, landmark.z)) landmarkFailures++;
        }
      }
    }
    check('placement', `${label}${seed}: no stamp changes the ground at a Phase 1 landmark`, landmarkFailures === 0, `${landmarkFailures} failures`);
    // placement.near (Phase 3, the lava rivers by a volcano): a placed site of a near preset in reach.
    if (presets.some((preset) => preset.placement && preset.placement.near)) {
      let nearSites = 0;
      let nearFailures = 0;
      for (const site of sites) {
        const near = presetsById.get(site.presetId).placement.near;
        if (!near) continue;
        nearSites++;
        if (!world.sitesNear(site.x, site.z, near.radius).some((other) => near.presets.includes(other.presetId))) nearFailures++;
      }
      check('placement', `${label}${seed}: every site with placement.near has a placed site of its near presets in reach`, nearFailures === 0, `${nearSites} such sites, ${nearFailures} without`);
    }
  }
  // The Phase 2 stamp types (the Phase 3 ones are placed by the water fixtures, testWaterStamps).
  if (presets === TERRAIN_FIXTURES) for (const type of STAMP_TYPES.filter((name) => Object.values(FIXTURE_STAMP_TYPE).includes(name))) check('placement', `stamp type ${type} is placed on some seed`, typesPlaced.has(type));
}

// ---- determinism ---------------------------------------------------------------------------------------------
function testDeterminism(worldFor = fixtureWorld, presets = TERRAIN_FIXTURES, label = '') {
  const first = worldFor(STAMP_SEED);
  const second = worldFor(STAMP_SEED);
  // The second world is asked far away first, then from the outside in: caches fill in another order.
  second.sitesNear(90000, -70000, 8000);
  for (let ring = 3; ring >= 0; ring--) second.sitesNear(ring * 7000, -ring * 5000, 6000);
  const firstSites = first.sitesNear(0, 0, SEARCH_RADIUS);
  const secondSites = second.sitesNear(0, 0, SEARCH_RADIUS);
  const firstHash = hashSiteList(firstSites);
  const secondHash = hashSiteList(secondSites);
  check('determinism', `${label}same seed, other query order: same site list and hash`, firstHash === secondHash && firstSites.length === secondSites.length, `${firstHash} / ${secondHash}`);
  const random = mulberry32(99);
  let heightMismatches = 0;
  const stamped = firstSites.flatMap((site) => site.stamps);
  for (let index = 0; index < 20000; index++) {
    const stamp = stamped[index % stamped.length];
    const x = stamp.minX + (stamp.maxX - stamp.minX) * random();
    const z = stamp.minZ + (stamp.maxZ - stamp.minZ) * random();
    if (first.heightAt(x, z) !== second.heightAt(x, z) || first.groundHeight(x, z) !== second.groundHeight(x, z)) heightMismatches++;
  }
  check('determinism', `${label}same seed: 20,000 stamped heights and collision heights identical`, heightMismatches === 0, `${heightMismatches} mismatches`);
  const otherHashes = ['DRIFTWING', 'HARNESS-1'].map((seed) => hashSiteList(worldFor(seed).sitesNear(0, 0, SEARCH_RADIUS)));
  check('determinism', `${label}other seeds give other site lists`, otherHashes.every((hash) => hash !== firstHash), otherHashes.join(', '));
  // The terrain worker receives the options through postMessage (a structured clone).
  const workerWorld = createWorldGen(STAMP_SEED, structuredClone({ ...WORLD_OPTIONS, presets }));
  const mainBuilder = createChunkBuilder(first, BUILDER_CONFIG);
  const workerBuilder = createChunkBuilder(workerWorld, BUILDER_CONFIG);
  let worstBuffer = 0;
  let builds = 0;
  for (const site of firstSites.slice(0, 12)) {
    for (const stamp of site.stamps) {
      const point = stamp.keyPoints[0];
      const cx = Math.floor(point.x / CHUNK);
      const cz = Math.floor(point.z / CHUNK);
      for (let lod = 0; lod < 4; lod++) {
        worstBuffer = Math.max(worstBuffer, compareMeshBuffers(buildChunkMesh(mainBuilder, BUILDER_CONFIG, cx, cz, lod), buildChunkMesh(workerBuilder, BUILDER_CONFIG, cx, cz, lod)));
        builds++;
      }
    }
  }
  check('determinism', `${label}worker-cloned options: ${builds} stamped chunk meshes bit-identical`, worstBuffer === 0, `max difference ${worstBuffer}`);
}

// ---- stamp checks -----------------------------------------------------------------------------------------------
/** The SITES_PER_TYPE sites of each fixture nearest to the stamp seed's origin. */
function stampSites(world) {
  const near = world.sitesNear(0, 0, SEARCH_RADIUS);
  return TERRAIN_FIXTURES.flatMap((preset) => near.filter((site) => site.presetId === preset.id).slice(0, SITES_PER_TYPE));
}

function sampleAround(world, x, z, radius, count) {
  let sum = 0;
  for (let index = 0; index < count; index++) {
    const angle = (index / count) * Math.PI * 2;
    sum += world.heightAt(x + Math.cos(angle) * radius, z + Math.sin(angle) * radius);
  }
  return sum / count;
}

function localPoint(stamp, along, across) {
  return { x: stamp.x + stamp.dirX * along - stamp.dirZ * across, z: stamp.z + stamp.dirZ * along + stamp.dirX * across };
}

/** Every site preset the lab places (the game's and the fixtures), by id. */
const SITE_PRESET_BY_ID = new Map([...PRESETS, ...TERRAIN_FIXTURES].map((preset) => [preset.id, preset]));

/**
 * The length (m) a site's carve stamp may have: its spec's range (the carve default, 2-3.2 km, when
 * the spec leaves it out), from 95 % of the shortest to 135 % of the longest (the meander lengthens
 * the path).
 */
function carveLengthRange(site, stamp) {
  const preset = SITE_PRESET_BY_ID.get(site.presetId);
  const spec = preset && preset.stamps ? preset.stamps[site.stamps.indexOf(stamp)] : null;
  const range = spec && spec.length !== undefined ? spec.length : [2000, 3200];
  const [low, high] = Array.isArray(range) ? range : [range, range];
  return [low * 0.95, high * 1.35];
}

function testShapes(world, sites) {
  for (const site of sites) {
    for (const stamp of site.stamps) {
      const label = `${stamp.type} (${site.id})`;
      if (stamp.type === 'cone') {
        const floor = world.heightAt(stamp.x, stamp.z);
        const rim = sampleAround(world, stamp.x, stamp.z, stamp.craterRadius, 16);
        check('shapes', `${label}: the crater floor lies at least half the crater depth below the rim`, rim - floor >= stamp.craterDepth * 0.5, `rim ${round(rim, 1)} m, floor ${round(floor, 1)} m, depth ${round(stamp.craterDepth, 1)} m`);
        check('shapes', `${label}: the rim stands at least 60 % of the cone height above its base`, rim - stamp.baseY >= stamp.height * 0.6, `rim ${round(rim - stamp.baseY, 1)} m above the base, height ${round(stamp.height, 1)} m`);
      } else if (stamp.type === 'carve') {
        const path = stamp.path;
        let worstWall = Infinity;
        let checked = 0;
        for (let index = 2; index <= path.length - 3; index++) {
          const point = path[index];
          const next = path[index + 1];
          const length = Math.hypot(next.x - point.x, next.z - point.z);
          const acrossX = -(next.z - point.z) / length;
          const acrossZ = (next.x - point.x) / length;
          const reach = point.halfWidth + point.wallWidth + 14;
          const floor = world.heightAt(point.x, point.z);
          const wallA = world.heightAt(point.x + acrossX * reach, point.z + acrossZ * reach);
          const wallB = world.heightAt(point.x - acrossX * reach, point.z - acrossZ * reach);
          worstWall = Math.min(worstWall, Math.min(wallA, wallB) - floor);
          checked++;
        }
        check('shapes', `${label}: the canyon floor lies at least 40 % of its depth below both walls`, checked > 0 && worstWall >= stamp.depth * 0.4, `${checked} cross-sections, lowest wall ${round(worstWall, 1)} m above the floor, depth ${round(stamp.depth, 1)} m`);
        const downhill = path.every((point, index) => index === 0 || point.floorY <= path[index - 1].floorY);
        check('shapes', `${label}: the river floor only runs downhill`, downhill, `${round(path[0].floorY, 1)} m -> ${round(path[path.length - 1].floorY, 1)} m`);
        const [shortest, longest] = carveLengthRange(site, stamp);
        check('shapes', `${label}: the canyon is ${round(shortest, 0)}-${round(longest, 0)} m long (its spec)`, stamp.length >= shortest && stamp.length <= longest, `${round(stamp.length, 0)} m`);
      } else if (stamp.type === 'cliffStep') {
        const side = stamp.channelWidth + 25;
        const top = localPoint(stamp, -70, side);
        const bottom = localPoint(stamp, stamp.poolAlong + stamp.pool + 30, side);
        const drop = world.heightAt(top.x, top.z) - world.heightAt(bottom.x, bottom.z);
        check('shapes', `${label}: the cliff drops at least 75 % of its step`, drop >= stamp.drop * 0.75, `drop ${round(drop, 1)} m of ${round(stamp.drop, 1)} m`);
      } else if (stamp.type === 'gorge') {
        const floor = world.heightAt(stamp.x, stamp.z);
        check('shapes', `${label}: the gorge floor lies at least 70 % of its depth below the rim`, stamp.rimY - floor >= stamp.depth * 0.7, `rim ${round(stamp.rimY, 1)} m, floor ${round(floor, 1)} m`);
        const [anchorA, anchorB] = stamp.anchors;
        const padA = world.heightAt(anchorA.x, anchorA.z);
        const padB = world.heightAt(anchorB.x, anchorB.z);
        check('shapes', `${label}: both bridge pads are level with the rim`, Math.abs(padA - stamp.rimY) < 0.01 && Math.abs(padB - stamp.rimY) < 0.01, `${round(padA, 2)} m and ${round(padB, 2)} m, rim ${round(stamp.rimY, 2)} m`);
      } else if (stamp.type === 'flatten') {
        let low = Infinity;
        let high = -Infinity;
        let groundLow = Infinity;
        let groundHigh = -Infinity;
        for (let along = -stamp.length / 2; along <= stamp.length / 2; along += stamp.length / 40) {
          for (let across = -stamp.width / 2; across <= stamp.width / 2; across += stamp.width / 6) {
            const point = localPoint(stamp, along, across);
            const height = world.heightAt(point.x, point.z);
            const ground = world.groundHeight(point.x, point.z);
            low = Math.min(low, height);
            high = Math.max(high, height);
            groundLow = Math.min(groundLow, ground);
            groundHigh = Math.max(groundHigh, ground);
          }
        }
        check('shapes', `${label}: the strip is flat (heightAt within 1 cm)`, high - low <= 0.01, `${round(high - low, 4)} m over the strip`);
        check('shapes', `${label}: the strip is flat for collision (groundHeight within 1 cm)`, groundHigh - groundLow <= 0.01, `${round(groundHigh - groundLow, 4)} m over the strip`);
      } else if (stamp.type === 'basin' || stamp.type === 'crater') {
        const floor = world.heightAt(stamp.x, stamp.z);
        check('shapes', `${label}: the bowl's floor lies at least 80 % of its depth below the rim`, stamp.rimY - floor >= stamp.depth * 0.8, `rim ${round(stamp.rimY, 1)} m, floor ${round(floor, 1)} m, depth ${round(stamp.depth, 1)} m`);
        // The bowl holds its water: along the outline (just outside it) the ground stands above every level.
        let lowestRim = Infinity;
        for (const body of site.waters) {
          for (let index = 0; index < 96; index++) {
            const angle = (index / 96) * Math.PI * 2;
            let reach = 0;
            while (reach < stamp.radius * 1.3 && waterOutlineContains(body, stamp.x + Math.cos(angle) * reach, stamp.z + Math.sin(angle) * reach)) reach += 1;
            lowestRim = Math.min(lowestRim, world.groundHeight(stamp.x + Math.cos(angle) * (reach + 1), stamp.z + Math.sin(angle) * (reach + 1)) - body.level);
          }
        }
        check('shapes', `${label}: the ground just outside the water's outline stands above its level all round`, site.waters.length > 0 && lowestRim > 0, `lowest ${round(lowestRim, 2)} m above the level`);
      } else if (stamp.type === 'terraces') {
        let worstFlat = 0;
        let stepsDown = true;
        let previous = Infinity;
        for (const shelf of stamp.shelves) {
          const floors = [];
          for (const across of [-stamp.width * 0.3, 0, stamp.width * 0.3]) {
            for (const share of [0.15, 0.35, 0.55]) {
              const point = localPoint(stamp, -stamp.length / 2 + stamp.stepLength * (shelf.index + share), across);
              floors.push(world.heightAt(point.x, point.z));
            }
          }
          worstFlat = Math.max(worstFlat, Math.max(...floors) - Math.min(...floors));
          if (!(shelf.floorY < previous)) stepsDown = false;
          previous = shelf.floorY;
        }
        check('shapes', `${label}: every shelf's pool floor is flat (within 1 cm)`, worstFlat <= 0.01, `${round(worstFlat, 4)} m`);
        check('shapes', `${label}: the shelves step down the slope`, stepsDown, `${stamp.shelves.length} shelves, ${round(stamp.topY, 1)} -> ${round(stamp.bottomY, 1)} m`);
      } else if (stamp.type === 'atoll') {
        // The islets stand out of the sea on the rim, around a lagoon under it.
        const islets = stamp.islets.map((islet) => world.heightAt(islet.x, islet.z) - WATER);
        const lagoon = world.heightAt(stamp.x, stamp.z) - WATER;
        check('shapes', `${label}: every islet stands out of the sea around a lagoon under it`, islets.every((height) => height > 0.5) && lagoon < -3,
          `islets ${islets.map((height) => round(height, 1)).join(', ')} m, lagoon ${round(lagoon, 1)} m`);
      } else if (stamp.type === 'reef') {
        // The sand hollow lies deep, and nothing on the reef flat breaks the surface.
        let highest = -Infinity;
        for (let index = 0; index < 32; index++) {
          const angle = (index / 32) * Math.PI * 2;
          for (const reach of [stamp.pocketRadius * 1.4, stamp.radius * 0.6, stamp.radius * 0.85]) {
            highest = Math.max(highest, world.heightAt(stamp.x + Math.sin(angle) * reach, stamp.z - Math.cos(angle) * reach));
          }
        }
        const hollow = world.heightAt(stamp.x, stamp.z) - WATER;
        check('shapes', `${label}: the hollow lies deep and the reef flat stays under the sea`, hollow < -6 && highest < WATER - 0.4, `hollow ${round(hollow, 1)} m, highest flat ${round(highest - WATER, 2)} m`);
      } else if (stamp.type === 'seaStacks') {
        // Every stack and every arch leg stands well out of the sea.
        const stacks = stamp.stacks.map((stack) => world.heightAt(stack.x, stack.z) - WATER);
        const legs = stamp.arches.flatMap((arch) => arch.legs.map((leg) => world.heightAt(leg.x, leg.z) - WATER));
        check('shapes', `${label}: every stack and arch leg stands out of the sea`, stacks.length >= 2 && stacks.every((height) => height > 20) && legs.every((height) => height > 15),
          `stacks ${stacks.map((height) => round(height)).join(', ')} m, legs ${legs.map((height) => round(height)).join(', ')} m`);
      } else if (stamp.type === 'estuary') {
        // The channel lies below the sea from its mouth to its head.
        const depths = [];
        for (let share = 0.05; share <= 0.96; share += 0.15) {
          depths.push(world.heightAt(stamp.mouthX + stamp.inlandX * stamp.channelLength * share, stamp.mouthZ + stamp.inlandZ * stamp.channelLength * share) - WATER);
        }
        check('shapes', `${label}: the channel is carved below the sea from its mouth to its head`, depths.every((depth) => depth < -0.5), `${depths.map((depth) => round(depth, 1)).join(', ')} m`);
      } else if (stamp.type === 'giant') {
        // The breath of preset 68 stands at a fixed offset from the site: the base is the site's ground.
        check('shapes', `${label}: the base is the site's own ground`, Math.abs(stamp.baseY - site.groundY) < 1e-6, `base ${round(stamp.baseY, 2)} m, site ${round(site.groundY, 2)} m`);
        const nose = world.heightAt(stamp.faceX, stamp.faceZ);
        check('shapes', `${label}: the nose's tip stands at faceY (within 1 m)`, Math.abs(nose - stamp.faceY) < 1, `${round(nose, 2)} m, faceY ${round(stamp.faceY, 2)} m`);
        const chest = localPoint(stamp, stamp.length * 0.19, 0);
        const chestHeight = world.heightAt(chest.x, chest.z) - stamp.baseY;
        check('shapes', `${label}: the chest stands at least 90 % of the height above the base`, chestHeight >= stamp.height * 0.9, `${round(chestHeight, 1)} m, height ${round(stamp.height, 1)} m`);
        // The face reads: the nose stands above the brow, the brow above the eye hollows.
        const brow = localPoint(stamp, stamp.length * 0.43, 0);
        const eye = localPoint(stamp, stamp.length * 0.415, stamp.length * 0.024);
        const browHeight = world.heightAt(brow.x, brow.z);
        const eyeHeight = world.heightAt(eye.x, eye.z);
        check('shapes', `${label}: the face reads (nose over brow over eye hollow)`, nose > browHeight && browHeight > eyeHeight + 5, `nose ${round(nose, 1)} m, brow ${round(browHeight, 1)} m, eye ${round(eyeHeight, 1)} m`);
      } else if (stamp.type === 'delta') {
        // Every channel lies below sea level halfway down the fan, and the flats between the shallows
        // and the plain along the fan's middle (away from the channels).
        const middle = Math.floor(stamp.samples / 2);
        let deepest = -Infinity;
        for (let channel = 0; channel < stamp.channels; channel++) {
          const point = localPoint(stamp, 0, stamp.centres[channel * stamp.samples + middle]);
          deepest = Math.max(deepest, world.heightAt(point.x, point.z));
        }
        check('shapes', `${label}: every channel is cut below sea level halfway down the fan`, deepest < WATER - 1, `shallowest channel ${round(deepest, 2)} m`);
        let flatsOutside = 0;
        let flats = 0;
        for (let row = 1; row < 6; row++) {
          const along = -stamp.length / 2 + (row / 6) * stamp.length;
          const index = Math.min(stamp.samples - 2, Math.floor((along + stamp.length / 2) / 4));
          for (const share of [-0.4, -0.2, 0, 0.2, 0.4]) {
            const across = share * stamp.width * (0.25 + 0.25 * (row / 6));
            let nearChannel = false;
            for (let channel = 0; channel < stamp.channels; channel++) if (Math.abs(across - stamp.centres[channel * stamp.samples + index]) < stamp.channelWidth * 1.2) nearChannel = true;
            if (nearChannel) continue;
            const point = localPoint(stamp, along, across);
            const height = world.heightAt(point.x, point.z);
            flats++;
            if (height < stamp.shallowY - 0.01 || height > stamp.plainY + 0.01) flatsOutside++;
          }
        }
        check('shapes', `${label}: the flats lie between the shallows and the plain`, flats > 0 && flatsOutside === 0, `${flatsOutside} of ${flats} samples outside ${round(stamp.shallowY, 2)}..${round(stamp.plainY, 2)} m`);
      } else {
        const top = world.heightAt(stamp.x, stamp.z);
        check('shapes', `${label}: the islet stands at least 70 % of its height above the sea`, top - WATER >= stamp.height * 0.7, `${round(top, 1)} m, height ${round(stamp.height, 1)} m`);
      }
    }
  }
}

function coveredByOther(stamps, stamp, x, z) {
  return stamps.some((other) => other !== stamp && x >= other.minX && x <= other.maxX && z >= other.minZ && z <= other.maxZ);
}

function testFalloff(world, sites) {
  const allStamps = world.sitesNear(0, 0, SEARCH_RADIUS + 10000).flatMap((site) => site.stamps);
  for (const site of sites) {
    for (const stamp of site.stamps) {
      let outsideChanged = 0;
      let outsideChecked = 0;
      for (let index = 0; index < 400; index++) {
        const share = index / 400;
        const perimeter = [
          [stamp.minX - 1 + (stamp.maxX - stamp.minX + 2) * share, stamp.minZ - 1],
          [stamp.minX - 1 + (stamp.maxX - stamp.minX + 2) * share, stamp.maxZ + 1],
          [stamp.minX - 1, stamp.minZ - 1 + (stamp.maxZ - stamp.minZ + 2) * share],
          [stamp.maxX + 1, stamp.minZ - 1 + (stamp.maxZ - stamp.minZ + 2) * share],
        ];
        for (const [x, z] of perimeter) {
          if (coveredByOther(allStamps, stamp, x, z)) continue;
          outsideChecked++;
          if (world.heightAt(x, z) !== world.unstampedHeightAt(x, z)) outsideChanged++;
        }
      }
      check('falloff', `${stamp.type} (${site.id}): outside its bounds nothing changes`, outsideChanged === 0 && outsideChecked > 0, `${outsideChecked} points, ${outsideChanged} changed`);
      let worstStep = 0;
      let worstShare = 0;
      let steepSteps = 0;
      let phase1Jumps = 0;
      const centres = stamp.keyPoints;
      for (const centre of centres) {
        for (const angle of [0, Math.PI / 4, Math.PI / 2, (3 * Math.PI) / 4]) {
          const dirX = Math.cos(angle);
          const dirZ = Math.sin(angle);
          const span = 1600;
          const heightAlong = (travelled) => world.heightAt(centre.x + dirX * travelled, centre.z + dirZ * travelled);
          const unstampedAlong = (travelled) => world.unstampedHeightAt(centre.x + dirX * travelled, centre.z + dirZ * travelled);
          /** The largest share of a 0.5 m step's change that one of its ten 5 cm sub-steps holds. */
          const jumpShare = (sample, end) => {
            const start = sample(end - 0.5);
            const change = Math.abs(sample(end) - start);
            let fine = 0;
            let before = start;
            for (let sub = 1; sub <= 10; sub++) {
              const at = sample(end - 0.5 + sub * 0.05);
              fine = Math.max(fine, Math.abs(at - before));
              before = at;
            }
            return change > 0 ? fine / change : 0;
          };
          let previous = heightAlong(-span);
          for (let travelled = -span + 0.5; travelled <= span; travelled += 0.5) {
            const height = heightAlong(travelled);
            const change = Math.abs(height - previous);
            if (change > worstStep) worstStep = change;
            if (change > STEEP_STEP_M) {
              steepSteps++;
              const share = jumpShare(heightAlong, travelled);
              if (share > JUMP_SHARE && jumpShare(unstampedAlong, travelled) > JUMP_SHARE) phase1Jumps++;
              else worstShare = Math.max(worstShare, share);
            }
            previous = height;
          }
        }
      }
      check('falloff', `${stamp.type} (${site.id}): no discontinuity across the stamp`, worstShare <= JUMP_SHARE,
        `largest 0.5 m step ${round(worstStep, 2)} m (slope ${round(worstStep / 0.5, 1)}); ${steepSteps} steps over ${STEEP_STEP_M} m refined, the worst keeping ${round(worstShare * 100, 1)} % of its change in one 5 cm sub-step (a jump keeps ~100 %); ${phase1Jumps} jumps already in the unstamped Phase 1 surface`);
    }
  }
}

function testPaint(world, sites, seed = STAMP_SEED) {
  const plain = createWorldGen(seed, PHASE1_OPTIONS);
  const colour = new Float32Array(3);
  const plainColour = new Float32Array(3);
  // The place each type's paint shows; the paint expected is the fixture's own (the Phase 2 fixtures
  // paint ash, riverbed, wet rock, riverbed, tarmac and basalt; the water fixtures sand, ash,
  // travertine, ice and salt).
  const expected = {
    cone: (stamp) => [{ x: stamp.x, z: stamp.z }, stamp.paint],
    carve: (stamp) => [stamp.path[Math.floor(stamp.path.length / 2)], stamp.paint],
    cliffStep: (stamp) => [{ x: stamp.poolX, z: stamp.poolZ }, stamp.paint],
    gorge: (stamp) => [{ x: stamp.x, z: stamp.z }, stamp.paint],
    flatten: (stamp) => [{ x: stamp.x, z: stamp.z }, stamp.paint],
    islandBase: (stamp) => [{ x: stamp.x + stamp.dirX * stamp.radius * 0.8, z: stamp.z + stamp.dirZ * stamp.radius * 0.8 }, stamp.paint],
    basin: (stamp) => [{ x: stamp.x, z: stamp.z }, stamp.paint],
    crater: (stamp) => [{ x: stamp.x, z: stamp.z }, stamp.paint],
    terraces: (stamp) => [{ x: stamp.shelves[0].x, z: stamp.shelves[0].z }, stamp.paint],
    atoll: (stamp) => [{ x: stamp.x, z: stamp.z }, stamp.paint],
    reef: (stamp) => [{ x: stamp.x + stamp.dirX * stamp.radius * 0.6, z: stamp.z + stamp.dirZ * stamp.radius * 0.6 }, stamp.paint],
    seaStacks: (stamp) => [{ x: stamp.stacks[0].x, z: stamp.stacks[0].z }, stamp.paint],
    estuary: (stamp) => [{ x: stamp.mouthX + stamp.inlandX * stamp.channelLength * 0.5, z: stamp.mouthZ + stamp.inlandZ * stamp.channelLength * 0.5 }, stamp.paint],
    giant: (stamp) => [localPoint(stamp, stamp.length * 0.19, 0), stamp.paint],
    delta: (stamp) => [{ x: stamp.x, z: stamp.z }, stamp.paint],
  };
  for (const site of sites) {
    const stamp = site.stamps[0];
    const [point, paint] = expected[stamp.type](stamp);
    const influence = world.stampInfluence(point.x, point.z);
    if (paint === null) {
      // An unpainted stamp (the arch chain's floor, the mangrove delta, where plants must grow) leaves
      // the ground its own colours.
      check('paint', `${stamp.type} (${site.id}): unpainted, the ground keeps its own colours`, influence.paint === null || influence.weight < 0.35, `${influence.paint} ${round(influence.weight, 2)}`);
      continue;
    }
    check('paint', `${stamp.type} (${site.id}): ${paint} paint at its place`, influence.paint === paint && influence.weight >= 0.6, `${influence.paint} ${round(influence.weight, 2)}`);
    const height = world.heightAt(point.x, point.z);
    world.faceColor(point.x, point.z, height, 0.05, 0, 0, 0.5, colour, 0);
    plain.faceColor(point.x, point.z, height, 0.05, 0, 0, 0.5, plainColour, 0);
    const difference = Math.abs(colour[0] - plainColour[0]) + Math.abs(colour[1] - plainColour[1]) + Math.abs(colour[2] - plainColour[2]);
    check('paint', `${stamp.type} (${site.id}): the face colour there is the paint, not the biome`, difference > 0.01, `colour change ${round(difference, 3)}`);
  }
}

/** Chunk coordinates around every key point of a stamp (3 x 3 each). */
function chunksNear(stamp) {
  const keys = new Map();
  for (const point of stamp.keyPoints) {
    const cx = Math.floor(point.x / CHUNK);
    const cz = Math.floor(point.z / CHUNK);
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) keys.set(`${cx + dx}:${cz + dz}`, [cx + dx, cz + dz]);
  }
  return [...keys.values()];
}

function testSeamsAndCollision(world, sites) {
  const builder = createChunkBuilder(world, BUILDER_CONFIG);
  const cache = new Map();
  const edgesOf = (cx, cz, lod) => {
    const key = `${cx}:${cz}:${lod}`;
    if (!cache.has(key)) {
      const mesh = buildChunkMesh(builder, BUILDER_CONFIG, cx, cz, lod);
      cache.set(key, { mesh, edges: extractEdges(mesh, CHUNK) });
    }
    return cache.get(key);
  };
  for (const site of sites) {
    for (const stamp of site.stamps) {
      const chunks = chunksNear(stamp);
      let seams = 0;
      let violations = 0;
      let worstCoverage = Infinity;
      let maxShared = 0;
      let maxGap = 0;
      let worstAttachment = 0;
      let phase1Skipped = 0;
      for (const [cx, cz] of chunks) {
        for (const [ncx, ncz, direction] of [[cx + 1, cz, 'east'], [cx, cz + 1, 'south']]) {
          for (let lod = 0; lod < 4; lod++) {
            for (let neighbourLod = 0; neighbourLod < 4; neighbourLod++) {
              if (!seamPairApplies(world, CHUNK, cx, cz, direction, lod, neighbourLod)) {
                phase1Skipped++;
                continue;
              }
              const own = edgesOf(cx, cz, lod);
              const other = edgesOf(ncx, ncz, neighbourLod);
              const seam = checkSeam(own.edges, other.edges, direction);
              seams++;
              violations += seam.violations;
              maxShared = Math.max(maxShared, seam.maxSharedDiff);
              maxGap = Math.max(maxGap, seam.maxGap);
              if (seam.worstCoverage !== null) worstCoverage = Math.min(worstCoverage, seam.worstCoverage);
              worstAttachment = Math.max(worstAttachment, checkSkirtAttachment(own.edges), checkSkirtAttachment(other.edges));
            }
          }
        }
      }
      check('seams', `${stamp.type} (${site.id}): ${seams} seams over ${chunks.length} chunks, every LOD pair on stamped edges, no cracks`, violations === 0 && worstAttachment <= 1e-3, `shared vertices within ${round(maxShared, 5)} m, largest T-junction gap ${round(maxGap, 1)} m, skirt margin at least ${round(worstCoverage, 2)} m, skirt attachment ${round(worstAttachment, 5)} m; ${phase1Skipped} pairs two or more LODs apart on untouched Phase 1 edges left to the ring layout`);
      const random = mulberry32(7);
      let worstCollision = 0;
      let samples = 0;
      for (const [cx, cz] of chunks) {
        const { mesh } = edgesOf(cx, cz, 0);
        for (let index = 0; index < 150; index++) {
          const localX = random() * CHUNK;
          const localZ = random() * CHUNK;
          const rendered = meshHeightAt(mesh, CHUNK, localX, localZ);
          const collision = world.groundHeight(cx * CHUNK + localX, cz * CHUNK + localZ);
          worstCollision = Math.max(worstCollision, Math.abs(rendered - collision));
          samples++;
        }
      }
      check('collision', `${stamp.type} (${site.id}): groundHeight matches the LOD0 mesh within ${COLLISION_LIMIT_M} m`, worstCollision <= COLLISION_LIMIT_M, `${samples} samples, worst ${round(worstCollision, 5)} m`);
    }
  }
}

// ---- real presets -----------------------------------------------------------------------------------------------
/** The world with the real preset list (src/spawns/presets/index.js), as the game builds it. */
function realWorld(seed) {
  return createWorldGen(seed, WORLD_OPTIONS);
}

/**
 * The stamp checks around the REAL presets' stamps (Milestone E): placement filters, determinism
 * (site-list hash twice, worker-cloned options), and on the SITES_PER_TYPE nearest sites of every
 * stamped real preset (on the first seed that has them) the shapes, falloff, paint, seams at every LOD
 * pair and collision against the rendered mesh. Nothing runs while no real preset stamps.
 */
/**
 * placement.near on the real lava rivers (36, "volcano near coast"): with the volcano preset in the list
 * every lava site has a placed volcano within its radius (seed DRIFTWING places one); without it the
 * lava rivers are never placed; the answer does not depend on the query order.
 */
function testNearPlacement() {
  const lava = PRESETS.find((preset) => preset.id === 'lavaRiversToSea');
  const volcano = PRESETS.find((preset) => preset.id === 'volcano');
  const radius = lava.placement.near.radius;
  const paired = createWorldGen('DRIFTWING', { ...WORLD_OPTIONS, presets: [volcano, lava] });
  const lavaSites = paired.sitesNear(0, 0, 90000).filter((site) => site.presetId === 'lavaRiversToSea');
  const distances = lavaSites.map((site) => Math.min(...paired.sitesNear(site.x, site.z, radius).filter((other) => other.presetId === 'volcano').map((other) => Math.hypot(other.x - site.x, other.z - site.z))));
  check('placement', 'lavaRiversToSea: placed only within its near radius of a placed volcano (DRIFTWING, 90 km)', lavaSites.length > 0 && distances.every((distance) => distance <= radius), `${lavaSites.length} sites, volcano at ${distances.map((distance) => round(distance / 1000, 1)).join(', ')} km`);
  const alone = createWorldGen('DRIFTWING', { ...WORLD_OPTIONS, presets: [lava] });
  check('placement', 'lavaRiversToSea: never placed in a world without the volcano preset', alone.sitesNear(0, 0, 90000).length === 0, `${alone.sitesNear(0, 0, 90000).length} sites`);
  const reversed = createWorldGen('DRIFTWING', { ...WORLD_OPTIONS, presets: [volcano, lava] });
  reversed.sitesNear(120000, 80000, 9000);
  for (const site of lavaSites) reversed.sitesNear(site.x, site.z, 2000);
  check('placement', 'lavaRiversToSea: the near rule gives the same sites in any query order', hashSiteList(reversed.sitesNear(0, 0, 90000)) === hashSiteList(paired.sitesNear(0, 0, 90000)));
}

function testRealPresets() {
  const stamped = PRESETS.filter((preset) => preset.kind === 'site' && (preset.stamps ?? []).length > 0);
  if (stamped.length === 0) {
    check('real', 'no real preset stamps the terrain yet: the fixture checks cover the stamps', true);
    return;
  }
  testPlacement(PRESETS, realWorld, 'real presets, ');
  testDeterminism(realWorld, PRESETS, 'real presets, ');
  for (const preset of stamped) {
    let found = null;
    for (const seed of [STAMP_SEED, ...SEEDS, ...REAL_SITE_SEEDS]) {
      const world = realWorld(seed);
      const sites = world.sitesNear(0, 0, SEARCH_RADIUS).filter((site) => site.presetId === preset.id).slice(0, SITES_PER_TYPE);
      if (sites.length > 0) {
        found = { seed, world, sites };
        break;
      }
    }
    check('real', `${preset.id}: placed within ${SEARCH_RADIUS / 1000} km on some seed`, found !== null, found ? `${found.seed}: ${found.sites.map((site) => `${site.id} at ${round(Math.hypot(site.x, site.z) / 1000, 1)} km`).join(', ')}` : 'none');
    if (!found) continue;
    testShapes(found.world, found.sites);
    testFalloff(found.world, found.sites);
    testPaint(found.world, found.sites, found.seed);
    testSeamsAndCollision(found.world, found.sites);
  }
}

// ---- benchmark --------------------------------------------------------------------------------------------------
function timePass(fn, xs, zs) {
  const started = process.hrtime.bigint();
  let sum = 0;
  for (let index = 0; index < xs.length; index++) sum += fn(xs[index], zs[index]);
  const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
  if (!Number.isFinite(sum)) throw new Error('benchmark produced a non-finite height');
  return elapsed;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/**
 * Times both functions over the same points: BENCH_WARMUP passes each first (the JIT settles), then
 * BENCH_PASSES short passes each over one slice of the points in turn, alternating which side goes first.
 * Each side's cost is the sum over the slices of its fastest pass there.
 */
function bench(label, baselineFn, stampedFn, xs, zs) {
  const slices = [];
  for (let start = 0; start < xs.length; start += BENCH_SLICE) slices.push([xs.subarray(start, start + BENCH_SLICE), zs.subarray(start, start + BENCH_SLICE)]);
  for (let pass = 0; pass < BENCH_WARMUP; pass++) {
    for (const [sliceX, sliceZ] of slices) {
      timePass(baselineFn, sliceX, sliceZ);
      timePass(stampedFn, sliceX, sliceZ);
    }
  }
  let baselineBest = 0;
  let stampedBest = 0;
  const ratios = [];
  for (const [sliceX, sliceZ] of slices) {
    let baseline = Infinity;
    let stamped = Infinity;
    for (let pass = 0; pass < BENCH_PASSES; pass++) {
      const stampedFirst = pass % 2 === 0;
      const first = timePass(stampedFirst ? stampedFn : baselineFn, sliceX, sliceZ);
      const second = timePass(stampedFirst ? baselineFn : stampedFn, sliceX, sliceZ);
      const baseMs = stampedFirst ? second : first;
      const stampMs = stampedFirst ? first : second;
      baseline = Math.min(baseline, baseMs);
      stamped = Math.min(stamped, stampMs);
      ratios.push(stampMs / baseMs);
    }
    baselineBest += baseline;
    stampedBest += stamped;
  }
  const best = stampedBest / baselineBest;
  const perCall = (ms) => round((ms * 1000) / xs.length, 3);
  check('benchmark', `${label}: within ${Math.round((COST_LIMIT - 1) * 100)} % of the Phase 1 cost`, best <= COST_LIMIT,
    `${perCall(stampedBest)} us vs ${perCall(baselineBest)} us per call (fastest passes, ratio ${round(best, 3)}); median pass ratio ${round(median(ratios), 3)}; ${xs.length} points in ${slices.length} slices x ${BENCH_PASSES} passes`);
}

function testBenchmark() {
  const stampedWorld = fixtureWorld(STAMP_SEED);
  const baselineWorld = createWorldGen(STAMP_SEED, PHASE1_OPTIONS);
  const sites = stampedWorld.sitesNear(0, 0, SEARCH_RADIUS);
  const stamps = sites.flatMap((site) => site.stamps);
  const random = mulberry32(4242);
  const count = 60000;
  const clearX = new Float64Array(count);
  const clearZ = new Float64Array(count);
  for (let filled = 0; filled < count;) {
    const x = (random() - 0.5) * 2 * SEARCH_RADIUS;
    const z = (random() - 0.5) * 2 * SEARCH_RADIUS;
    if (stampedWorld.stampsInCell(Math.floor(x / stampedWorld.SITE_CELL), Math.floor(z / stampedWorld.SITE_CELL)).length > 0) continue;
    clearX[filled] = x;
    clearZ[filled] = z;
    filled++;
  }
  // Dense: every point inside some stamp's bounds, taken stamp by stamp (the way chunk rows sample).
  const denseX = new Float64Array(count);
  const denseZ = new Float64Array(count);
  const perStamp = Math.ceil(count / stamps.length);
  for (let index = 0; index < count; index++) {
    const stamp = stamps[Math.floor(index / perStamp) % stamps.length];
    denseX[index] = stamp.minX + (stamp.maxX - stamp.minX) * random();
    denseZ[index] = stamp.minZ + (stamp.maxZ - stamp.minZ) * random();
  }
  const coldWorld = fixtureWorld(STAMP_SEED);
  const coldStarted = process.hrtime.bigint();
  coldWorld.heightAt(stamps[0].x, stamps[0].z);
  const coldMs = Number(process.hrtime.bigint() - coldStarted) / 1e6;
  check('benchmark', 'first query of a stamped cell (placement and stamp resolution, cached afterwards)', coldMs < 1000, `${round(coldMs, 1)} ms once per 2 km cell`);
  bench('heightAt, no stamps nearby', baselineWorld.heightAt, stampedWorld.heightAt, clearX, clearZ);
  bench('heightAt, stamps dense nearby', baselineWorld.heightAt, stampedWorld.heightAt, denseX, denseZ);
  bench('groundHeight, no stamps nearby', baselineWorld.groundHeight, stampedWorld.groundHeight, clearX.subarray(0, 20000), clearZ.subarray(0, 20000));
  bench('groundHeight, stamps dense nearby', baselineWorld.groundHeight, stampedWorld.groundHeight, denseX.subarray(0, 20000), denseZ.subarray(0, 20000));
}

// ---- phase 3: water-holding stamps, water bodies and region overlays ------------------------------------
/**
 * The Phase 2 real-preset world, recorded from the Phase 2 code (commit f4c2a50, before any Phase 3
 * change). The site-list hash covers the Phase 2 presets' sites (the first 30 of PRESETS): the Phase 3
 * site presets add sites of their own and must leave those where they were.
 */
const PHASE2_REAL_DIGESTS = Object.freeze({
  DRIFTWING: { meshes: '4ca2d12e93a5440a40928acd8f02754be8a76d96f1518bdd006e6e4cc3fb63e2', sites: '753c7ad07728b9a1' },
  'HARNESS-1': { meshes: '01d73057fae7adf80e6b498c653d4933380eab87df71c702f242fa5f25c40e53', sites: '40179d8108de3ff2' },
  'P2-TERRAIN': { meshes: '94f279ad6b775a08843693be7f693119cee66e2bb175589b7c4e4a003f8ea152', sites: '06628e3c54a53137' },
});
/**
 * The Phase 2 presets (wave 3 adds site presets of its own, which change the world as they must): the
 * Phase 2 world is rebuilt from these alone.
 */
const PHASE2_PRESET_IDS = Object.freeze([
  'tornado', 'supercell', 'waterspout', 'lenticular', 'microburst', 'glory', 'volcano', 'geyserField', 'slotCanyon', 'megaWaterfall',
  'whalePod', 'maelstrom', 'bioluminescentBay', 'starlingMurmuration', 'geeseFormation', 'thermalHawks', 'fireflies', 'eagleWingman', 'windFarm', 'ropeBridge',
  'abandonedAirfield', 'meteorShower', 'totalSolarEclipse', 'comet', 'skyLanternFestival', 'floatingIslands', 'skyWhale', 'crystalSpires', 'jetStream', 'stormChase',
]);
const PHASE2_OPTIONS = Object.freeze({ ...WORLD_OPTIONS, presets: PRESETS.filter((preset) => PHASE2_PRESET_IDS.includes(preset.id)) });
/** The seed the water and overlay fixtures are checked on (every one lies within 14 km of its origin). */
const WATER_SEED = 'HARNESS-1';
const WATER_OPTIONS = Object.freeze({ ...WORLD_OPTIONS, presets: WATER_FIXTURES });

/** The real presets' world as Phase 2 built it: meshes of every LOD, scatter and the site-list hash. */
function phase2RealDigest(world) {
  const builder = createLegacyChunkBuilder(world, BUILDER_CONFIG);
  const hash = createHash('sha256');
  for (const [cx, cz] of [[0, 0], [3, -2], [-7, 5], [40, 11], [-23, -31], [12, 30]]) {
    for (let lod = 0; lod < 4; lod++) {
      const floats = builder.vertexCount(lod) * 3;
      const output = { positions: new Float32Array(floats), normals: new Float32Array(floats), colors: new Float32Array(floats), minY: 0, maxY: 0, vertexCount: 0 };
      drainSteps(builder.buildMesh({ cx, cz, lod }, output));
      hash.update(Buffer.from(output.positions.buffer)).update(Buffer.from(output.normals.buffer)).update(Buffer.from(output.colors.buffer)).update(`${output.minY},${output.maxY},${output.vertexCount}`);
    }
    hash.update(Buffer.from(world.scatterChunk(cx, cz, 1).buffer));
  }
  return { meshes: hash.digest('hex'), sites: hashSiteList(world.sitesNear(0, 0, 30000)) };
}

/** The presets with their overlays removed (placement, stamps and waters unchanged). */
function withoutOverlays(presets) {
  return presets.map((preset) => {
    const copy = { ...preset };
    delete copy.overlays;
    return Object.freeze(copy);
  });
}

function testPhase3Worlds() {
  for (const seed of SEEDS) {
    const digest = phase2RealDigest(createWorldGen(seed, PHASE2_OPTIONS));
    const golden = PHASE2_REAL_DIGESTS[seed];
    check('phase3', `${seed}: the Phase 2 presets (no waters, no overlays): meshes, colours and scatter bit-identical to Phase 2`, digest.meshes === golden.meshes, digest.meshes.slice(0, 16));
    check('phase3', `${seed}: the Phase 2 presets: the site-list hash unchanged from Phase 2`, digest.sites === golden.sites, digest.sites);
  }
}

function testOverlays() {
  const withOverlays = createWorldGen(WATER_SEED, WATER_OPTIONS);
  const plain = createWorldGen(WATER_SEED, { ...WORLD_OPTIONS, presets: withoutOverlays(WATER_FIXTURES) });
  const sitesA = withOverlays.sitesNear(0, 0, 25000);
  const sitesB = plain.sitesNear(0, 0, 25000);
  check('overlays', 'overlays change no placement: the same sites with and without them', sitesA.map((site) => `${site.id}@${site.x},${site.z}`).join('|') === sitesB.map((site) => `${site.id}@${site.x},${site.z}`).join('|'), `${sitesA.length} sites`);
  const overlays = sitesA.flatMap((site) => site.overlays);
  // Every overlay that can reach the chunks below (sites a little farther out included).
  const allOverlays = withOverlays.sitesNear(0, 0, 45000).flatMap((site) => site.overlays);
  // Heights and collision heights: bit-identical at 20,000 points, half of them inside overlays.
  const random = mulberry32(99);
  let heightDiffs = 0;
  let groundDiffs = 0;
  let inside = 0;
  for (let index = 0; index < 20000; index++) {
    let x;
    let z;
    if (index % 2 === 0) {
      const overlay = overlays[index % overlays.length];
      x = overlay.x + (random() - 0.5) * (overlay.bounds.maxX - overlay.bounds.minX);
      z = overlay.z + (random() - 0.5) * (overlay.bounds.maxZ - overlay.bounds.minZ);
      inside++;
    } else {
      x = (random() - 0.5) * 50000;
      z = (random() - 0.5) * 50000;
    }
    if (withOverlays.heightAt(x, z) !== plain.heightAt(x, z)) heightDiffs++;
    if (withOverlays.groundHeight(x, z) !== plain.groundHeight(x, z)) groundDiffs++;
  }
  check('overlays', `overlays never change height: 20,000 heights bit-identical (${inside} inside overlays)`, heightDiffs === 0, `${heightDiffs} differ`);
  check('overlays', 'overlays never change the collision height: 20,000 groundHeight samples bit-identical', groundDiffs === 0, `${groundDiffs} differ`);
  // Colours and scatter change only inside an overlay's bounds.
  const sample = withOverlays.createOverlaySample();
  const colourA = new Float32Array(3);
  const colourB = new Float32Array(3);
  let colourOutside = 0;
  let colourInside = 0;
  for (let index = 0; index < 20000; index++) {
    const overlay = overlays[index % overlays.length];
    const x = overlay.x + (random() - 0.5) * (overlay.bounds.maxX - overlay.bounds.minX) * 1.6;
    const z = overlay.z + (random() - 0.5) * (overlay.bounds.maxZ - overlay.bounds.minZ) * 1.6;
    const height = plain.heightAt(x, z);
    const hash = random();
    withOverlays.faceColor(x, z, height, 0.1, 0, 0, hash, colourA, 0);
    plain.faceColor(x, z, height, 0.1, 0, 0, hash, colourB, 0);
    const changed = colourA[0] !== colourB[0] || colourA[1] !== colourB[1] || colourA[2] !== colourB[2];
    withOverlays.overlayAt(x, z, sample);
    if (changed && sample.weight <= 0) colourOutside++;
    if (changed) colourInside++;
  }
  check('overlays', 'face colours change only where an overlay has weight (and do change inside them)', colourOutside === 0 && colourInside > 2000, `${colourInside} changed inside, ${colourOutside} outside`);
  let scatterOutside = 0;
  let scatterChunks = 0;
  for (const overlay of overlays) {
    const cx = Math.floor(overlay.x / CHUNK);
    const cz = Math.floor(overlay.z / CHUNK);
    for (const [x, z] of [[cx, cz], [cx + 8, cz], [cx, cz - 9]]) {
      const a = withOverlays.scatterChunk(x, z, 1);
      const b = plain.scatterChunk(x, z, 1);
      const chunkMinX = x * CHUNK;
      const chunkMinZ = z * CHUNK;
      const touches = allOverlays.some((other) => other.bounds.maxX >= chunkMinX && other.bounds.minX <= chunkMinX + CHUNK && other.bounds.maxZ >= chunkMinZ && other.bounds.minZ <= chunkMinZ + CHUNK);
      const same = a.length === b.length && a.every((value, index) => value === b[index]);
      if (!touches && !same) scatterOutside++;
      scatterChunks++;
    }
  }
  check('overlays', 'the vegetation scatter changes only in chunks an overlay reaches', scatterOutside === 0, `${scatterChunks} chunks, ${scatterOutside} changed outside`);
  // The species each overlay plants grow there.
  const speciesSeen = new Set();
  for (const overlay of overlays) {
    const cx = Math.floor(overlay.x / CHUNK);
    const cz = Math.floor(overlay.z / CHUNK);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const raw = withOverlays.scatterChunk(cx + dx, cz + dz, 1);
        for (let index = 5; index < raw.length; index += 7) if (raw[index] >= 6) speciesSeen.add(raw[index]);
      }
    }
  }
  check('overlays', 'every Phase 3 species (6-12) grows in its overlays', [6, 7, 8, 9, 10, 11, 12].every((type) => speciesSeen.has(type)), [...speciesSeen].sort((a, b) => a - b).join(', '));
  check('overlays', 'outside every overlay no Phase 3 species grows (the base biomes are unchanged)', (() => {
    for (let index = 0; index < 40; index++) {
      const cx = Math.floor((random() - 0.5) * 200);
      const cz = Math.floor((random() - 0.5) * 200);
      const chunkMinX = cx * CHUNK;
      const chunkMinZ = cz * CHUNK;
      if (allOverlays.some((other) => other.bounds.maxX >= chunkMinX && other.bounds.minX <= chunkMinX + CHUNK && other.bounds.maxZ >= chunkMinZ && other.bounds.minZ <= chunkMinZ + CHUNK)) continue;
      const raw = withOverlays.scatterChunk(cx, cz, 1);
      for (let at = 5; at < raw.length; at += 7) if (raw[at] >= 6) return false;
    }
    return true;
  })());
  // Overlay resolution determinism: a second world asked in the reverse order.
  const reversed = createWorldGen(WATER_SEED, structuredClone(WATER_OPTIONS));
  const far = reversed.sitesNear(0, 0, 25000).slice().reverse();
  const lines = (list) => list.flatMap((site) => site.overlays.map((overlay) => overlayHashLine(overlay))).sort().join('|');
  check('overlays', 'overlay resolution is deterministic (a worker-cloned world asked far cells first)', lines(far) === lines(sitesA) && hashSiteList(far) === hashSiteList(sitesA), `${overlays.length} overlays, site hash ${hashSiteList(sitesA)}`);
  check('overlays', 'the site-list hash covers the overlays and waters (it differs without the overlays)', hashSiteList(sitesA) !== hashSiteList(sitesB));
  // The overlay attribute: equal on both threads (worker-cloned options), non-zero in each overlay kind.
  const mainBuilder = createChunkBuilder(withOverlays, BUILDER_CONFIG);
  const workerBuilder = createChunkBuilder(createWorldGen(WATER_SEED, structuredClone(WATER_OPTIONS)), BUILDER_CONFIG);
  let worst = 0;
  const kinds = { sweep: 0, material: 0, stripe: 0 };
  for (const overlay of overlays) {
    const cx = Math.floor(overlay.x / CHUNK);
    const cz = Math.floor(overlay.z / CHUNK);
    for (const lod of [0, 2]) {
      const a = buildChunkMesh(mainBuilder, BUILDER_CONFIG, cx, cz, lod);
      const b = buildChunkMesh(workerBuilder, BUILDER_CONFIG, cx, cz, lod);
      worst = Math.max(worst, compareMeshBuffers(a, b));
      for (let index = 0; index < a.overlays.length; index += 4) {
        if (a.overlays[index] - Math.floor(a.overlays[index]) > 0) kinds.sweep++;
        if (a.overlays[index + 2] > 0.5) kinds.material++;
        if (a.overlays[index + 3] > 0.5) kinds.stripe++;
      }
    }
  }
  check('overlays', 'the overlay attribute is bit-identical on both threads (with positions and colours)', worst === 0, `max difference ${worst}`);
  check('overlays', 'the overlay attribute carries the tint sweep, the ice material and the stripes', kinds.sweep > 0 && kinds.material > 0 && kinds.stripe > 0, JSON.stringify(kinds));
  const empty = buildChunkMesh(createChunkBuilder(createWorldGen(WATER_SEED, PHASE1_OPTIONS), BUILDER_CONFIG), BUILDER_CONFIG, 0, 0, 0);
  check('overlays', 'without overlays the attribute is all zeros', empty.overlays.every((value) => value === 0));
}

function testWaterStamps() {
  const world = createWorldGen(WATER_SEED, WATER_OPTIONS);
  const near = world.sitesNear(0, 0, SEARCH_RADIUS);
  const stamped = WATER_FIXTURES.filter((preset) => (preset.stamps ?? []).length > 0);
  const sites = stamped.flatMap((preset) => near.filter((site) => site.presetId === preset.id).slice(0, SITES_PER_TYPE));
  check('phase3', `every water fixture (${stamped.length}) has ${SITES_PER_TYPE} sites on ${WATER_SEED}`, stamped.every((preset) => sites.filter((site) => site.presetId === preset.id).length === SITES_PER_TYPE),
    sites.map((site) => `${site.stamps[0].type} ${round(Math.hypot(site.x, site.z) / 1000, 1)} km`).join(', '));
  const typesPlaced = new Set(sites.map((site) => site.stamps[0].type));
  check('phase3', 'every Phase 3 stamp type (basin, crater, terraces, delta) is placed', ['basin', 'crater', 'terraces', 'delta'].every((type) => typesPlaced.has(type)), [...typesPlaced].join(', '));
  testShapes(world, sites);
  testFalloff(world, sites);
  testPaint(world, sites, WATER_SEED);
  testSeamsAndCollision(world, sites);
}

// ---- run ---------------------------------------------------------------------------------------------------------
const started = Date.now();
testPhase1();
testValidation();
testPlacement();
testDeterminism();
const stampWorld = fixtureWorld(STAMP_SEED);
const sites = stampSites(stampWorld);
check('shapes', `every stamp type has ${SITES_PER_TYPE} sites on ${STAMP_SEED}`, TERRAIN_FIXTURES.every((preset) => sites.filter((site) => site.presetId === preset.id).length === SITES_PER_TYPE),
  sites.map((site) => `${FIXTURE_STAMP_TYPE[site.presetId]} ${round(Math.hypot(site.x, site.z) / 1000, 1)} km`).join(', '));
testShapes(stampWorld, sites);
testFalloff(stampWorld, sites);
testPaint(stampWorld, sites);
testSeamsAndCollision(stampWorld, sites);
testNearPlacement();
testRealPresets();
testPhase3Worlds();
testOverlays();
testWaterStamps();
testBenchmark();
runGroundMetrics();

let failed = 0;
for (const result of results) {
  if (!result.pass) failed++;
  if (VERBOSE || !result.pass || result.test === 'benchmark' || result.test === 'ground') {
    process.stdout.write(`${result.pass ? 'PASS' : 'FAIL'}  [${result.test}] ${result.name}${result.detail ? `: ${result.detail}` : ''}\n`);
  }
}
process.stdout.write(`terrain lab: ${results.length - failed}/${results.length} checks passed in ${Math.round((Date.now() - started) / 1000)} s\n`);
process.exit(failed === 0 ? 0 : 1);

// ---- smooth ground -----------------------------------------------------------------------------------
/** Reproducible, widely separated samples. The centre must be well inside a biome; the whole chunk counts. */
function groundSamples(world) {
  const random = mulberry32(163);
  const seen = new Set();
  const climate = {};
  const weights = new Float64Array(5);
  const mountains = [];
  const chunks = world.BIOMES.map(() => []);
  for (let i = 0; i < 100000 && (mountains.length < 48 || chunks.some((group) => group.length < 512)); i++) {
    const cx = Math.floor((random() - 0.5) * 480);
    const cz = Math.floor((random() - 0.5) * 480);
    const id = cx + cz * 480;
    if (seen.has(id)) continue;
    seen.add(id);
    const x = (cx + 0.5) * CHUNK;
    const z = (cz + 0.5) * CHUNK;
    world.climate(x, z, climate);
    world.biomeWeights(climate.temperature, climate.moisture, weights);
    const biome = weights.findIndex((weight) => weight >= 0.9);
    if (biome < 0) continue;
    if (chunks[biome].length < 512) chunks[biome].push({ cx, cz, lod: 0 });
    // Same mountain height cut as worldgen.findNearest.
    if (biome === 0 && mountains.length < 48 && world.heightAt(x, z) >= 320) mountains.push({ cx, cz });
  }
  return { mountains, chunks };
}

function colourStep(colours, a, b) {
  const r = colours[a] - colours[b];
  const g = colours[a + 1] - colours[b + 1];
  const bDiff = colours[a + 2] - colours[b + 2];
  return Math.sqrt(r * r + g * g + bDiff * bDiff);
}

function timedMesh(builder, job, output) {
  const start = performance.now();
  drainSteps(builder.buildMesh(job, output));
  return performance.now() - start;
}

function runGroundMetrics() {
  const world = createWorldGen('GROUND-1', PHASE1_OPTIONS);
  const { mountains, chunks } = groundSamples(world);
  const builder = createChunkBuilder(world, BUILDER_CONFIG);
  const legacy = createLegacyChunkBuilder(world, BUILDER_CONFIG);
  const n = CONFIG.LOD_RESOLUTIONS[0];
  const side = n + 1;
  const triangleArea = (CHUNK / n) ** 2 / 2;
  const mesh = chunkMeshViews(new ArrayBuffer(chunkMeshBytes(n)), n);
  const old = legacyMeshViews(legacy, 0);
  const linear = new Float32Array(side * side * 3);
  const meadow = world.PALETTES[4];
  const flower = [0, 1, 2].map((c) => (meadow[9 + c] + meadow[12 + c] + meadow[15 + c]) / 3);
  const times = [];
  const previousTimes = [];
  let steps = 0;
  let previousSteps = 0;
  let samples = 0;
  for (const { key, index } of world.BIOMES) {
    let area = 0;
    const sum = [0, 0, 0];
    const previous = [0, 0, 0];
    for (const [k, job] of chunks[index].entries()) {
      // Alternate first mover and reuse both output buffers, as in a flying worker. Drop warmup pairs.
      const oldMs = k % 2 ? timedMesh(legacy, job, old) : 0;
      const ms = timedMesh(builder, job, mesh);
      const previousMs = k % 2 ? oldMs : timedMesh(legacy, job, old);
      if (k >= BENCH_WARMUP && k < 64) {
        times.push(ms);
        previousTimes.push(previousMs);
      }
      // Decode in linear RGB, including the expected flower colour. Each lattice edge counts once.
      const colours = mesh.groundColors;
      for (let v = 0; v < side * side; v++) {
        const cover = FLOWER_COVERAGE * (colours[4 * v + 3] / 255);
        for (let c = 0; c < 3; c++) linear[v * 3 + c] = (colours[4 * v + c] / 255) ** 2 * (1 - cover) + flower[c] * cover;
        if (k >= 64) continue;
        if (v % side) steps += colourStep(linear, 3 * v, 3 * (v - 1));
        if (v >= side) steps += colourStep(linear, 3 * v, 3 * (v - side));
      }
      if (k < 64) samples++;
      for (let q = 0; q < n * n; q++) {
        const face = 18 * q;
        if (k < 64) {
          // First triangle shares edges with the second in this quad, the one north and the one west.
          previousSteps += colourStep(old.colors, face, face + 9);
          if (q % n) previousSteps += colourStep(old.colors, face, face - 9);
          if (q >= n) previousSteps += colourStep(old.colors, face, face - 18 * n + 9);
        }
        // Compare the exact same gentle triangles at their centroids, including the old real face hashes.
        const v = (q + Math.floor(q / n)) * 3;
        for (let t = 0; t < 2; t++) {
          const offset = face + t * 9;
          if (old.normals[offset + 1] <= 0.8) continue;
          area += triangleArea;
          for (let c = 0; c < 3; c++) {
            sum[c] += (linear[v + 3 + c] + linear[v + 3 * side + c] + linear[v + t * 3 * (side + 1) + c]) / 3;
            previous[c] += old.colors[offset + c];
          }
        }
      }
      if (k >= 63 && area >= 4e6) break;
    }
    const errors = sum.map((value, c) => value / previous[c] - 1);
    check('ground', `${key}: gentle ground RGB parity within 6%`, area >= 4e6 && errors.every((error) => Math.abs(error) <= 0.06),
      `${round(area / 1e6, 2)} km2, RGB ${errors.map((error) => round(error * 100, 2) + '%').join(', ')}`);
  }
  const step = steps / (samples * 2 * n * side);
  const previousStep = previousSteps / (samples * (3 * n * n - 2 * n));
  check('ground', 'confetti: mean neighbour colour step at most a quarter of legacy', step <= previousStep * 0.25,
    `${round(step, 5)} vs ${round(previousStep, 5)}, ratio ${round(step / previousStep)} over ${samples} chunks`);
  const cost = median(times);
  const previousCost = median(previousTimes);
  check('ground', 'LOD0 build time within 1.15x legacy', cost <= 1.15 * previousCost,
    `median ${round(cost)} vs ${round(previousCost)} ms/chunk, ratio ${round(cost / previousCost)} over ${times.length} pairs`);

  let reference;
  for (const [lod, resolution] of CONFIG.LOD_RESOLUTIONS.entries()) {
    const output = chunkMeshViews(new ArrayBuffer(chunkMeshBytes(resolution)), resolution);
    const count = (resolution + 1) ** 2;
    const sums = [0, 0, 0];
    for (const { cx, cz } of mountains) {
      drainSteps(builder.buildMesh({ cx, cz, lod }, output));
      for (let v = 0; v < count; v++) {
        sums[0] += output.groundWeights[v * 4 + 3];
        sums[1] += output.groundWeights[v * 4 + 2];
        sums[2] += output.groundWeights[v * 4];
      }
    }
    const means = sums.map((value) => value / (255 * count * mountains.length));
    if (lod === 0) {
      reference = means;
      continue;
    }
    const delta = Math.max(...means.map((value, i) => Math.abs(value - reference[i])));
    check('ground', `LOD${lod} mountain rock, snow, grass means within 0.05 of LOD0`, mountains.length >= 40 && delta <= 0.05,
      `${means.map((v) => round(v, 4)).join(', ')} vs ${reference.map((v) => round(v, 4)).join(', ')}, max delta ${round(delta, 4)} over ${mountains.length} chunks`);
  }
}

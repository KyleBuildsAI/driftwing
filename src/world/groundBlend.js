// The continuous counterpart of worldgen.faceColor, evaluated once per lattice vertex.
import { STAMP_PAINTS } from './stamps.js';

export const FLOWER_COVERAGE = 0.42;
const SOFTNESS = [1, 1.5, 2.4, 3.6];
// Coarser central differences understate the slope. Match the mean rock cover on the lab mountains.
const SLOPE_GAIN = [1, 1.02, 1.05, 1.13];

// Grass, sand, snow, rock. The remainder is soil.
const OVERLAY_WEIGHTS = {
  cherryBlossom: [1, 0, 0, 0],
  autumnForest: [1, 0, 0, 0],
  lavenderFields: [1, 0, 0, 0],
  tulipFields: [1, 0, 0, 0],
  bambooGrove: [1, 0, 0, 0],
  riceTerraces: [1, 0, 0, 0],
  redwoodForest: [0.5, 0, 0, 0],
  mangrove: [0.5, 0, 0, 0],
  saguaroDesert: [0, 1, 0, 0],
  frozen: [0, 0, 1, 0],
  saltFlat: [0, 0, 0.6, 0],
  badlands: [0, 0, 0, 0.35],
};
const PAINT_WEIGHTS = {
  ash: [0, 0, 0, 0],
  basalt: [0, 0, 0, 0.85],
  wetRock: [0, 0, 0, 1],
  tarmac: [0, 0, 0, 0],
  riverbed: [0, 0, 0, 0.25],
  salt: [0, 0, 0.7, 0],
  sand: [0, 1, 0, 0],
  travertine: [0, 0, 0.35, 0.65],
  mud: [0, 0, 0, 0],
  ice: [0, 0, 1, 0],
  coral: [0, 0, 0, 0.6],
};

function clamp01(t) { return t < 0 ? 0 : t > 1 ? 1 : t; }
function smoothstep(lo, hi, value) {
  const t = clamp01((value - lo) / (hi - lo));
  return t * t * (3 - 2 * t);
}
function soft(edge, width, value) { return smoothstep(edge - width, edge + width, value); }
function mix(a, b, t) { return a + (b - a) * t; }

// Palettes are packed linear RGB triples. The scratch colours below each hold just one triple.
function shade(out, palette, a, b, t) {
  for (let c = 0; c < 3; c++) out[c] = mix(palette[a * 3 + c], palette[b * 3 + c], t);
}
function tint(out, palette, index, t) {
  for (let c = 0; c < 3; c++) out[c] = mix(out[c], palette[index * 3 + c], t);
}
function blendWeights(out, weights, share) {
  out.grass = mix(out.grass, weights[0], share);
  out.sand = mix(out.sand, weights[1], share);
  out.snow = mix(out.snow, weights[2], share);
  out.rock = mix(out.rock, weights[3], share);
}

// The thresholds and shade indices of paintShade at faceHash = 0.5.
function paintShade(out, steep, p, paint, slope, patch, width) {
  switch (paint) {
    case 'ash':
      shade(out, p, 0, 1, soft(-0.2, width, patch));
      tint(out, p, 2, soft(0.35, width, patch));
      tint(out, p, 3, soft(0.5, width, slope));
      break;
    case 'basalt':
      shade(out, p, 0, 1, soft(0, width, patch));
      tint(out, p, 3, soft(0.55, width, slope));
      break;
    case 'wetRock':
      shade(out, p, 2, 1, soft(0.1, width, patch));
      shade(steep, p, 3, 0, soft(0, width, patch));
      tint(out, steep, 0, soft(0.6, width, slope));
      break;
    case 'tarmac':
      shade(out, p, 0, 1, soft(-0.1, width, patch));
      tint(out, p, 2, soft(0.25, width, patch));
      break;
    case 'riverbed':
      shade(out, p, 0, 1, soft(0.15, width, patch));
      tint(out, p, 2, 1 - soft(-0.25, width, patch));
      break;
    case 'salt':
      shade(out, p, 2, 0, soft(-0.3, width, patch));
      tint(out, p, 1, soft(0.2, width, patch));
      break;
    case 'sand':
      shade(out, p, 1, 0, soft(-0.2, width, patch));
      tint(out, p, 3, soft(0.35, width, patch));
      tint(out, p, 2, soft(0.4, width, slope));
      break;
    case 'travertine':
      shade(out, p, 0, 3, soft(0.1, width, patch));
      shade(steep, p, 2, 1, soft(0, width, patch));
      tint(out, steep, 0, soft(0.35, width, slope));
      break;
    case 'mud':
      shade(out, p, 3, 0, soft(-0.15, width, patch));
      tint(out, p, 1, soft(0.25, width, patch));
      tint(out, p, 2, soft(0.3, width, slope));
      break;
    case 'ice':
      shade(out, p, 1, 0, soft(-0.2, width, patch));
      tint(out, p, 2, soft(0.3, width, patch));
      break;
    case 'coral':
      shade(out, p, 2, 0, soft(-0.15, width, patch));
      tint(out, p, 1, soft(0.2, width, patch));
      break;
  }
}

export function createGroundBlend(worldGen) {
  const { WATER_LEVEL, DUNE_COS, DUNE_SIN, PALETTES, PAINT_PALETTES, noise } = worldGen;
  const paints = Object.fromEntries(STAMP_PAINTS.map((name, index) => [name, PAINT_PALETTES[index]]));
  // No scratch state survives an evaluate call. Each interleaved build owns its sample and flags.
  const climate = { temperature: 0, moisture: 0 };
  const weights = new Float64Array(5);
  const shares = new Float64Array(5);
  const overlay = worldGen.createOverlaySample();
  const base = new Float64Array(3);
  const accent = new Float64Array(3);
  const stone = new Float64Array(3);

  function createSample() {
    return {
      color: new Float64Array(3), rockColor: new Float64Array(3),
      grass: 0, sand: 0, snow: 0, rock: 0, flowers: 0, ice: 0,
      overlay: null, overlayWeight: 0, overlayShare: 0,
      hasOverlays: worldGen.hasOverlays, hasStamps: worldGen.hasStamps,
    };
  }

  function applyOverlay(x, z, slope, patch, softness, out) {
    worldGen.overlayAt(x, z, overlay);
    const record = overlay.overlay;
    if (record === null) return;
    out.overlay = record;
    out.overlayWeight = overlay.weight;
    const amount = smoothstep(0.35, 0.65, overlay.weight + 0.12 * patch);
    if (overlay.material) out.ice = amount;
    const share = amount * (1 - smoothstep(0.42, 0.6, slope));
    out.overlayShare = share;
    if (!share || (!record.stripes && !record.palette)) return;
    if (record.stripes) {
      // Narrow rows converge to their mean as they recede into the distance.
      const colors = record.stripes.colors;
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        for (let i = 0; i < colors.length; i++) sum += colors[i][c];
        out.color[c] = mix(out.color[c], sum / colors.length, share);
      }
    } else {
      const dark = soft(-0.2, 0.12 * softness, patch);
      const light = soft(0.3, 0.12 * softness, patch);
      const drift = 0.5 * smoothstep(0.45, 0.8, noise(x, z, 1 / 11, 45));
      const hue = drift ? noise(x, z, 1 / 37, 46) : 0;
      const hueA = soft(-0.22, 0.12 * softness, hue);
      const hueB = soft(0.22, 0.12 * softness, hue);
      // Some palettes have biome variants. Blend those variants with the same biome shares.
      for (let c = 0; c < 3; c++) out.color[c] *= 1 - share;
      for (let i = 0; i < 5; i++) {
        if (!shares[i]) continue;
        const p = record.palette[i];
        shade(base, p, 0, 1, dark);
        tint(base, p, 2, light);
        if (drift) {
          shade(accent, p, 3, 4, hueA);
          tint(accent, p, 5, hueB);
          tint(base, accent, 0, drift);
        }
        for (let c = 0; c < 3; c++) out.color[c] += base[c] * shares[i] * share;
      }
    }
    if (record.palette) blendWeights(out, OVERLAY_WEIGHTS[record.paletteName], share);
    out.flowers *= 1 - share;
  }

  function applyPaint(x, z, slope, patch, softness, out) {
    const influence = worldGen.stampInfluence(x, z);
    if (!influence.weight) return;
    const share = smoothstep(0.35, 0.65, influence.weight + 0.12 * patch);
    if (!share) return;
    const paint = influence.paint;
    paintShade(base, accent, paints[paint], paint, slope, patch, 0.12 * softness);
    tint(out.color, base, 0, share);
    tint(out.rockColor, base, 0, share);
    blendWeights(out, PAINT_WEIGHTS[paint], share);
    out.flowers *= 1 - share;
  }

  function evaluate(x, z, height, normalX, normalY, normalZ, lod, out) {
    worldGen.climate(x, z, climate);
    worldGen.biomeWeights(climate.temperature, climate.moisture, weights);
    const snowLine = 140 + 640 * climate.temperature;
    const shore = 1 - smoothstep(WATER_LEVEL + 1.5, WATER_LEVEL + 2.9, height);
    const slope = Math.min(1, (1 - normalY) * SLOPE_GAIN[lod]);
    const softness = SOFTNESS[lod];
    const pick = clamp01(0.5 + 0.62 * (0.75 * noise(x, z, 1 / 70, 46) + 0.25 * noise(x, z, 1 / 21, 45))) * 0.88 + 0.06;
    const patch = noise(x, z, 1 / 48, 44);
    out.color[0] = out.color[1] = out.color[2] = 0;
    out.rockColor[0] = out.rockColor[1] = out.rockColor[2] = 0;
    out.grass = out.sand = out.snow = out.rock = out.flowers = out.ice = 0;
    out.overlay = null;
    out.overlayWeight = out.overlayShare = 0;

    let cumulative = 0;
    let remaining = 1;
    for (let i = 0; i < 5; i++) {
      cumulative += weights[i];
      const next = i === 4 ? 0 : soft(cumulative, 0.045 * softness, pick);
      const share = remaining - next;
      shares[i] = share;
      remaining = next;
      if (share <= 0) continue;
      const p = PALETTES[i];
      let grass = 0, sand = 0, snow = 0, rock;
      let rockPalette = p;
      let rockIndex;
      switch (i) {
        case 0: { // Snow peaks
          rock = smoothstep(0.32, 0.60, slope);
          shade(stone, p, 0, 1, soft(0, 0.15 * softness, patch));
          rockPalette = stone;
          rockIndex = 0;
          snow = smoothstep(snowLine - 70, snowLine + 15, height + 35 * patch) * (1 - shore);
          shade(base, p, 1, 2, Math.max(shore, soft(0, 0.2 * softness, patch)));
          shade(accent, p, 4, 3, Math.max(smoothstep(0.24, 0.5, slope), 0.35 * smoothstep(0.35, 0.75, patch)));
          tint(base, accent, 0, snow);
          break;
        }
        case 1: { // Pine valleys
          rock = smoothstep(0.36, 0.62, slope);
          rockIndex = 4;
          snow = smoothstep(snowLine - 45, snowLine + 20, height + 30 * patch);
          const forest = smoothstep(-0.08, 0.16, worldGen.forestNoise(x, z));
          const needles = Math.max(shore, forest * smoothstep(0.05, 0.3, patch));
          grass = (1 - snow) * (1 - needles);
          shade(base, p, 0, 1, soft(-0.25, 0.12 * softness, patch));
          tint(base, p, 2, soft(0.3, 0.12 * softness, patch));
          tint(base, p, 0, forest);
          tint(base, p, 3, needles);
          tint(base, p, 5, snow);
          break;
        }
        case 2: { // Dune sea
          const top = smoothstep(62, 78, height) * (1 - smoothstep(0.14, 0.26, slope));
          const red = soft(0, 0.15 * softness, patch);
          const salt = 1 - smoothstep(18, 26, height + 3 * patch);
          const lee = smoothstep(0.05, 0.2, -(normalX * DUNE_COS + normalZ * DUNE_SIN));
          rock = smoothstep(0.28, 0.52, slope) + 0.5 * top * red;
          rockIndex = 3;
          sand = (1 - top) * (1 - salt);
          snow = 0.6 * salt * (1 - top);
          grass = 0.5 * top * (1 - red);
          shade(base, p, 0, 1, soft(0.1, 0.15 * softness, patch));
          tint(base, p, 2, lee);
          tint(base, p, 5, salt);
          shade(accent, p, 4, 3, red);
          tint(base, accent, 0, top);
          break;
        }
        case 3: { // Archipelago
          rock = smoothstep(0.34, 0.58, slope);
          rockIndex = 5;
          grass = smoothstep(WATER_LEVEL + 1.7, WATER_LEVEL + 3.3, height + 0.6 * patch);
          sand = 1 - grass;
          shade(base, p, 0, 1, smoothstep(WATER_LEVEL - 14, WATER_LEVEL - 10, height));
          tint(base, p, 2, smoothstep(WATER_LEVEL - 0.9, WATER_LEVEL + 0.3, height));
          shade(accent, p, 3, 4, soft(0.05, 0.15 * softness, patch));
          tint(base, accent, 0, grass);
          break;
        }
        default: { // Flower meadows
          rock = smoothstep(0.34, 0.56, slope);
          rockIndex = 2;
          grass = 1 - shore;
          shade(base, p, 0, 1, soft(0.05, 0.2 * softness, patch));
          tint(base, p, 2, shore);
          if (grass) out.flowers += share * (0.05 + 0.95 * smoothstep(0.18, 0.45, worldGen.flowerFieldNoise(x, z))) * grass;
          break;
        }
      }
      for (let c = 0; c < 3; c++) {
        out.color[c] += base[c] * share;
        out.rockColor[c] += rockPalette[rockIndex * 3 + c] * share;
      }
      const exposed = share * (1 - rock);
      out.grass += grass * exposed;
      out.sand += sand * exposed;
      out.snow += snow * exposed;
      out.rock += rock * share;
    }
    if (out.hasOverlays) applyOverlay(x, z, slope, patch, softness, out);
    if (out.hasStamps) applyPaint(x, z, slope, patch, softness, out);
    return out;
  }

  return { createSample, evaluate };
}

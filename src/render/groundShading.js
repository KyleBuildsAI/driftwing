// The ground's look: turns the chunk attributes (src/world/chunkMeshLayout.js) into albedo, normal and
// roughness for the terrain materials (docs/specs/ground-contract.md, section 6).
//
// Attributes read here: groundColor (rgb = square root of the linear ground colour, w = flowers),
// groundRock (rgb = square root of the linear rock colour, w = cavity), groundWeights (grass, sand,
// snow, rock; soil is the rest), overlay (slot + weight, sweep phase, ice, stripe coordinate).
import * as THREE from 'three/webgpu';
import {
  Fn, attribute, color, float, floor, fract, fwidth, int, mix, mod, normalView, oneMinus, saturate, sin, smoothstep, step,
  uniformArray, varying,
} from 'three/tsl';
import { OVERLAY_SWEEP_SLOTS } from '../world/overlays.js';

/** Colours a stripes overlay may have (validated in overlays.js). */
const STRIPE_COLORS = 4;
/** The stripe coordinate's offset: keeps it above 0 wherever a stripes overlay reaches. */
const STRIPE_OFFSET = 1024;

export function createGroundShading(ctx) {
  const { uniforms } = ctx;

  const groundColor = attribute('groundColor', 'vec4');
  const groundRock = attribute('groundRock', 'vec4');
  const groundWeights = attribute('groundWeights', 'vec4');
  const overlayData = attribute('overlay', 'vec4');
  // Decoded in the vertex stage, so the interpolation runs over linear colours.
  const baseColor = varying(groundColor.rgb.mul(groundColor.rgb));
  const rockColor = varying(groundRock.rgb.mul(groundRock.rgb));

  // ---- Region overlays: tint sweeps, stripes and ice -------------------------------------------------
  const vectors = (count) => Array.from({ length: count }, () => new THREE.Vector3(0, 0, 0));
  const sweepColorA = uniformArray(vectors(OVERLAY_SWEEP_SLOTS), 'vec3');
  const sweepColorB = uniformArray(vectors(OVERLAY_SWEEP_SLOTS), 'vec3');
  // Per slot: (period s, wave length m, 1 when a sweep uses the slot, stripe colours in the slot).
  const slotParams = uniformArray(Array.from({ length: OVERLAY_SWEEP_SLOTS }, () => new THREE.Vector4(600, 500, 0, 0)), 'vec4');
  const stripeColors = uniformArray(vectors(OVERLAY_SWEEP_SLOTS * STRIPE_COLORS), 'vec3');
  const iceColor = color(0xd4e4ef);

  /** The rows of a stripes overlay over the ground colour, softened to the row edge a pixel can show. */
  const withStripes = Fn(([base]) => {
    const coordinate = overlayData.w;
    const slot = int(floor(overlayData.x));
    const count = slotParams.element(slot).w.max(1);
    const along = coordinate.sub(STRIPE_OFFSET);
    const row = floor(along);
    const pixelRows = fwidth(coordinate);
    const colorOf = (index) => stripeColors.element(slot.mul(STRIPE_COLORS).add(int(mod(index, count))));
    const inRow = along.sub(row);
    const toNext = smoothstep(oneMinus(pixelRows.clamp(0.02, 0.5)), 1, inRow).mul(0.5);
    const toPrevious = oneMinus(smoothstep(0, pixelRows.clamp(0.02, 0.5), inRow)).mul(0.5);
    const rows = mix(mix(colorOf(row), colorOf(row.add(1)), toNext), colorOf(row.sub(1)), toPrevious);
    // Rows narrower than two pixels fall back to the vertex colour, which is their mean.
    const visible = step(0.5, coordinate).mul(oneMinus(smoothstep(0.35, 0.9, pixelRows))).mul(saturate(fract(overlayData.x).mul(1.003)));
    return mix(base, rows, visible);
  });

  /** The tint sweep: a colour wave travelling along the sweep direction, base -> colour A -> colour B. */
  const withSweep = Fn(([base]) => {
    const slot = int(floor(overlayData.x));
    const params = slotParams.element(slot);
    const wave = sin(overlayData.y.div(params.y).sub(uniforms.time.div(params.x)).mul(Math.PI * 2)).mul(0.5).add(0.5);
    const ramp = mix(mix(base, sweepColorA.element(slot), saturate(wave.mul(2))), sweepColorB.element(slot), saturate(wave.mul(2).sub(1)));
    return mix(base, ramp, fract(overlayData.x).mul(0.85).mul(params.z));
  });

  const ice = saturate(overlayData.z);

  // ---- Flowers: the meadows' three colours ------------------------------------------------------------
  const flowerColor = color(0xf2c94c);
  const FLOWER_SHARE = 0.42;

  const albedo = Fn(() => {
    const ground = withStripes(withSweep(baseColor));
    const flowered = mix(ground, flowerColor, groundColor.w.mul(FLOWER_SHARE));
    const iced = mix(flowered, iceColor.mul(flowered.add(0.6).mul(0.65)), ice.mul(0.7));
    return mix(iced, rockColor, groundWeights.w);
  })();

  return {
    albedo,
    normalView,
    roughness: mix(float(0.95), float(0.36), ice),
    /** The sweep's uniform arrays: the vegetation turns with the same wave (terrain.js). */
    sweep: { colorA: sweepColorA, colorB: sweepColorB, params: slotParams },

    /** Fills a slot with a tint sweep (a resolved overlay's `tintSweep`). */
    setSweep(slot, tintSweep) {
      const [first, second] = tintSweep.colors;
      sweepColorA.array[slot].set(first[0], first[1], first[2]);
      sweepColorB.array[slot].set(second[0], second[1], second[2]);
      const params = slotParams.array[slot];
      params.x = tintSweep.periodSeconds;
      params.y = tintSweep.width * 4;
      params.z = 1;
    },

    /** Fills a slot with a stripes overlay's row colours (a resolved overlay's `stripes`). */
    setStripes(slot, stripes) {
      stripes.colors.forEach((rgb, index) => stripeColors.array[slot * STRIPE_COLORS + index].set(rgb[0], rgb[1], rgb[2]));
      slotParams.array[slot].w = stripes.colors.length;
    },

    /** Marks a slot as free of sweeps before the slots are filled again. */
    clearSweep(slot) {
      slotParams.array[slot].z = 0;
    },

    /** The loading fade waits until this answers true (terrain.js, isReadyAround). */
    isReady() {
      return true;
    },

    update() {},
    dispose() {},
  };
}

// Builds terrain chunk meshes and vegetation scatter from the world generator. Runs inside the
// terrain worker, and on the main thread as a time-sliced fallback when workers are unavailable.
import { chunkVertexCount, edgeVertex } from './chunkMeshLayout.js';
import { createGroundBlend } from './groundBlend.js';
import { VEGETATION_SPECIES, speciesById } from './vegetationSpecies.js';
import { OVERLAY_SWEEP_WEIGHT_MAX, sweepPhase } from './overlays.js';

export function createChunkBuilder(worldGen, config) {
  const chunkSize = config.chunkSize;
  const resolutions = config.lodResolutions;
  const skirtDepths = config.skirtDepths;
  const maxInstances = config.maxInstances;
  const headerFloats = config.headerFloats;
  const typeCount = config.vegetationTypes;
  const kinds = worldGen.VEGETATION;
  const blend = createGroundBlend(worldGen);
  const scratchPools = resolutions.map(() => []);
  const overlaySample = typeof worldGen.createOverlaySample === 'function' ? worldGen.createOverlaySample() : null;
  const typeCounts = new Int32Array(typeCount);
  const typeCursor = new Int32Array(typeCount);
  const climateScratch = { temperature: 0, moisture: 0 };
  const weightScratch = new Float64Array(5);
  const tint = new Float64Array(3);
  const scale = new Float64Array(4);
  const finestResolution = resolutions[0];
  const coarsestResolution = resolutions[resolutions.length - 1];
  const finestStep = chunkSize / finestResolution;
  const samplesPerWindow = finestResolution / coarsestResolution;
  // Used only after the last yield, so all jobs can share it.
  const edgeMinima = new Float64Array(coarsestResolution);

  function srgbToLinear(channel) {
    return channel < 0.04045 ? channel * 0.0773993808 : Math.pow(channel * 0.9478672986 + 0.0521327014, 2.4);
  }
  function hexToLinearTriplet(hex) {
    return [srgbToLinear(((hex >> 16) & 255) / 255), srgbToLinear(((hex >> 8) & 255) / 255), srgbToLinear((hex & 255) / 255)];
  }
  // Foliage / rock tints per vegetation type, per biome (snow, pine, dunes, archipelago, meadows).
  const TINTS = [
    [[0x2b4a42, 0x33554a, 0x55746b], [0x2d5733, 0x386638, 0x284c30, 0x42703c], [0x55653a], [0x356a3c], [0x3b6838, 0x47743f]],
    [[0x5b6f45, 0x687a48], [0x4d7837, 0x5b873e, 0xb3822e], [0x78883f], [0x2c7639, 0x3b8b45, 0x24663a, 0x4f9a48], [0x6c983c, 0x83a642, 0xa3ae48, 0xd08738, 0xc49a3c]],
    [[0x4c8a3a], [0x4c8a3a], [0x6a8c3e, 0x7a9442], [0x4a8c38, 0x62a046, 0x3b7632, 0x74a84c], [0x5a9440]],
    [[0x767a86, 0x8a8a92, 0x676b78], [0x777163, 0x6a7658, 0x847e6e], [0xab6547, 0xbb8550, 0x965842], [0x847868, 0x978c78], [0x969084, 0xa69c88]],
    [[0x4d7845], [0x4d7845], [0x4b7843, 0x5c8849, 0x69904f], [0x5c8849], [0x5c8849]],
    [[0xe58fa6], [0xe58fa6], [0xe58fa6], [0xe58fa6], [0xe58fa6]],
  ].map((perBiome) => perBiome.map((variants) => variants.map(hexToLinearTriplet)));
  const FLOWER_TINTS = [0xe58fa6, 0xf2c94c, 0xa58fd8, 0xf2a7bd, 0xf6efe2].map(hexToLinearTriplet);
  // The species' tints per biome, in the same layout as TINTS (types 6-12 follow types 0-5).
  for (const species of VEGETATION_SPECIES) TINTS[species.id] = species.tints.map((variants) => variants.map(hexToLinearTriplet));
  const SINK = [0.25, 0.25, 0.25, 0, 0.2, 0.05, ...VEGETATION_SPECIES.map((species) => species.sink)];

  function vertexCount(lod) {
    return chunkVertexCount(resolutions[lod]);
  }

  // A chunk is smaller than one placement cell, so its corners cover every cell it touches.
  function touchesOverlay(x, z) {
    if (!worldGen.hasOverlays) return false;
    for (let corner = 0; corner < 4; corner++) {
      const list = worldGen.overlaysAt(x + (corner & 1) * chunkSize, z + (corner >> 1) * chunkSize);
      for (let i = 0; i < list.length; i++) {
        const bounds = list[i].bounds;
        if (bounds.maxX >= x && bounds.minX <= x + chunkSize && bounds.maxZ >= z && bounds.minZ <= z + chunkSize) return true;
      }
    }
    return false;
  }

  // Until all rows have voted, x holds the weight and y a local candidate number.
  function recordOverlay(scratch, overlays, offset) {
    const { sample, candidates, totals } = scratch;
    const record = sample.overlay;
    overlays[offset + 2] = sample.ice;
    if (!record || (!record.tintSweep && !record.stripes)) return;
    let index = 0;
    while (index < candidates.length && candidates[index].id !== record.id) index++;
    if (index === candidates.length) {
      candidates.push(record);
      totals[index] = 0;
    }
    totals[index] += sample.overlayWeight;
    overlays[offset] = Math.min(record.stripes ? sample.overlayShare : sample.overlayWeight, OVERLAY_SWEEP_WEIGHT_MAX);
    overlays[offset + 1] = index;
  }

  function resolveOverlay(scratch, overlays, originX, originZ, step, side) {
    const { candidates, totals } = scratch;
    let winner = 0;
    for (let i = 1; i < candidates.length; i++) {
      if (totals[i] > totals[winner] || (totals[i] === totals[winner] && candidates[i].id < candidates[winner].id)) winner = i;
    }
    const record = candidates[winner];
    const stripes = record.stripes;
    const slot = (stripes || record.tintSweep).slot;
    // Keep slot, phase and row coordinate continuous even beyond the owner's falloff.
    for (let j = 0; j < side; j++) {
      const z = originZ + j * step;
      for (let i = 0; i < side; i++) {
        const x = originX + i * step;
        const offset = (j * side + i) * 4;
        overlays[offset] = slot + (overlays[offset + 1] === winner ? overlays[offset] : 0);
        overlays[offset + 1] = record.tintSweep ? sweepPhase(record, x, z) : 0;
        if (stripes) overlays[offset + 3] = 1024 + ((x - record.x) * stripes.acrossX + (z - record.z) * stripes.acrossZ) / stripes.width;
      }
    }
    candidates.length = 0;
  }

  function packGround(output, offset, sample, cavity) {
    const { normals, groundColors, groundRocks, groundWeights } = output;
    const { color, rockColor } = sample;
    for (let c = 0; c < 3; c++) {
      groundColors[offset + c] = Math.round(255 * Math.sqrt(color[c]));
      groundRocks[offset + c] = Math.round(255 * Math.sqrt(rockColor[c]));
    }
    normals[offset + 3] = 0;
    groundColors[offset + 3] = Math.round(255 * sample.flowers);
    groundRocks[offset + 3] = Math.round(255 * cavity);
    // Round cumulative shares so a fully covered vertex uses exactly 255 units.
    const grass = Math.round(255 * sample.grass);
    const sand = Math.round(255 * (sample.grass + sample.sand));
    const snow = Math.round(255 * (sample.grass + sample.sand + sample.snow));
    groundWeights[offset] = grass;
    groundWeights[offset + 1] = sand - grass;
    groundWeights[offset + 2] = snow - sand;
    groundWeights[offset + 3] = Math.min(255 - snow, Math.round(255 * sample.rock));
  }

  function copyFour(array, from, to) {
    for (let c = 0; c < 4; c++) array[to + c] = array[from + c];
  }

  // The minimum of each coarsest window on the finest lattice bounds every possible neighbour.
  // Reuse samples on our own lattice. Boundary samples belong to both adjacent windows.
  function measureEdgeMinima(side, heights, resolution, pitch, originX, originZ) {
    const interval = finestResolution / resolution;
    edgeMinima.fill(Infinity);
    for (let i = 0; i <= finestResolution; i++) {
      let height;
      if (i % interval === 0) {
        const top = edgeVertex(resolution, side, i / interval);
        height = heights[(Math.floor(top / (resolution + 1)) + 1) * pitch + top % (resolution + 1) + 1];
      } else {
        const x = side === 1 ? 0 : side === 3 ? chunkSize : i * finestStep;
        const z = side === 0 ? 0 : side === 2 ? chunkSize : i * finestStep;
        height = worldGen.heightAt(originX + x, originZ + z);
      }
      const window = Math.floor(i / samplesPerWindow);
      if (window < coarsestResolution) edgeMinima[window] = Math.min(edgeMinima[window], height);
      if (i && i % samplesPerWindow === 0) edgeMinima[window - 1] = Math.min(edgeMinima[window - 1], height);
    }
  }

  function buildSkirts(output, heights, resolution, depth, stamped, originX, originZ) {
    const { positions, normals, overlays, groundColors, groundRocks, groundWeights } = output;
    const stride = resolution + 1;
    const pitch = stride + 2;
    const segments = resolution / coarsestResolution;
    let bottom = stride * stride;
    let floor = Infinity;
    for (let side = 0; side < 4; side++) {
      if (stamped) measureEdgeMinima(side, heights, resolution, pitch, originX, originZ);
      for (let i = 0; i < stride; i++, bottom++) {
        const top = edgeVertex(resolution, side, i);
        let height = heights[(Math.floor(top / stride) + 1) * pitch + top % stride + 1];
        if (stamped) {
          if (i > 0) height = Math.min(height, edgeMinima[Math.floor((i - 1) / segments)]);
          if (i < resolution) height = Math.min(height, edgeMinima[Math.floor(i / segments)]);
        }
        floor = Math.min(floor, height - depth);
        positions[bottom * 3] = positions[top * 3];
        positions[bottom * 3 + 1] = height - depth;
        positions[bottom * 3 + 2] = positions[top * 3 + 2];
        copyFour(normals, top * 4, bottom * 4);
        copyFour(overlays, top * 4, bottom * 4);
        copyFour(groundColors, top * 4, bottom * 4);
        copyFour(groundRocks, top * 4, bottom * 4);
        copyFour(groundWeights, top * 4, bottom * 4);
      }
    }
    return floor;
  }

  /** One row per slice. Each live generator owns its height ring and overlay votes until the last yield. */
  function* buildMesh(job, output) {
    const { lod, cx, cz } = job;
    const resolution = resolutions[lod];
    const step = chunkSize / resolution;
    const side = resolution + 1;
    const pitch = side + 2;
    const originX = cx * chunkSize;
    const originZ = cz * chunkSize;
    const depth = skirtDepths[lod];
    const scratch = scratchPools[lod].pop() ?? {
      heights: new Float64Array(pitch * pitch), sample: blend.createSample(), candidates: [], totals: [],
    };
    const { heights, sample } = scratch;
    const { positions, normals, overlays } = output;
    sample.hasStamps = worldGen.hasStamps && worldGen.stampsOverlap(originX, originZ, originX + chunkSize, originZ + chunkSize);
    sample.hasOverlays = touchesOverlay(originX, originZ);
    overlays.fill(0);
    let minY = Infinity;
    let maxY = -Infinity;
    // Stay one row ahead of the central differences. Only surface samples affect the bounds.
    for (let row = -1; row <= side; row++) {
      const start = (row + 1) * pitch + 1;
      for (let i = -1; i <= side; i++) {
        heights[start + i] = worldGen.heightAt(originX + i * step, originZ + row * step);
      }
      if (row < 1) continue;
      const j = row - 1;
      for (let i = 0; i < side; i++) {
        const at = start - pitch + i;
        const h = heights[at];
        if (h < minY) minY = h;
        if (h > maxY) maxY = h;
        const vertex = j * side + i;
        positions[vertex * 3] = i * step;
        positions[vertex * 3 + 1] = h;
        positions[vertex * 3 + 2] = j * step;
        const left = heights[at - 1];
        const right = heights[at + 1];
        const up = heights[at - pitch];
        const down = heights[at + pitch];
        const dx = left - right;
        const dz = up - down;
        const lengthInv = 1 / Math.sqrt(dx * dx + 4 * step * step + dz * dz);
        const nx = dx * lengthInv;
        const ny = 2 * step * lengthInv;
        const nz = dz * lengthInv;
        const offset = vertex * 4;
        normals[offset] = Math.round(32767 * nx);
        normals[offset + 1] = Math.round(32767 * ny);
        normals[offset + 2] = Math.round(32767 * nz);
        const cavity = 0.5 + 0.5 * Math.max(-1, Math.min(1, 6 * ((left + right + up + down) * 0.25 - h) / step));
        blend.evaluate(originX + i * step, originZ + j * step, h, nx, ny, nz, lod, sample);
        packGround(output, offset, sample, cavity);
        if (sample.hasOverlays) recordOverlay(scratch, overlays, offset);
      }
      yield;
    }
    if (scratch.candidates.length) resolveOverlay(scratch, overlays, originX, originZ, step, side);
    const floor = buildSkirts(output, heights, resolution, depth, sample.hasStamps, originX, originZ);
    output.minY = sample.hasStamps ? floor : minY - depth;
    output.maxY = maxY;
    output.vertexCount = vertexCount(lod);
    scratchPools[lod].push(scratch);
  }

  function computeScale(type, baseScale, variant) {
    const detail = variant * 7.31 - Math.floor(variant * 7.31);
    const detailB = variant * 3.17 - Math.floor(variant * 3.17);
    let scaleX = baseScale;
    let scaleY = baseScale;
    let scaleZ = baseScale;
    const species = speciesById(type);
    if (species !== null) {
      // Rows keep their length (they tile along the stripe); everything else varies a little in girth.
      if (species.rows) scaleX = 1;
      else {
        scaleX = baseScale * (0.9 + 0.2 * detail);
        scaleZ = scaleX;
      }
    } else if (type === kinds.PINE) {
      scaleY = baseScale * (0.9 + 0.25 * detail);
    } else if (type === kinds.BROADLEAF) {
      scaleX = baseScale * (0.9 + 0.2 * detail);
      scaleZ = scaleX;
      scaleY = baseScale * (0.92 + 0.16 * detailB);
    } else if (type === kinds.PALM) {
      scaleY = baseScale * (0.94 + 0.14 * detail);
    } else if (type === kinds.ROCK) {
      scaleX = baseScale * (0.8 + 0.45 * detail);
      scaleY = baseScale * (0.62 + 0.4 * detailB);
      scaleZ = baseScale * (0.8 + 0.45 * (1 - detail));
    } else if (type === kinds.FLOWERS) {
      scaleY = baseScale * (0.85 + 0.3 * detail);
    }
    scale[0] = scaleX;
    scale[1] = scaleY;
    scale[2] = scaleZ;
    scale[3] = detailB;
  }

  function computeTint(type, variant, worldX, worldZ) {
    const species = speciesById(type);
    if (species !== null && species.rows && overlaySample !== null) {
      // A row takes its stripe's colour.
      worldGen.overlayAt(worldX, worldZ, overlaySample);
      const stripes = overlaySample.overlay !== null ? overlaySample.overlay.stripes : null;
      if (stripes !== null) {
        const count = stripes.colors.length;
        const color = stripes.colors[((overlaySample.stripe % count) + count) % count];
        tint[0] = color[0];
        tint[1] = color[1];
        tint[2] = color[2];
        return;
      }
    }
    if (type === kinds.FLOWERS) {
      const cellPick = worldGen.hash2(Math.floor(worldX / 60), Math.floor(worldZ / 60), 7);
      const detail = variant * 5.19 - Math.floor(variant * 5.19);
      const index = variant < 0.72 ? Math.min(2, Math.floor(cellPick * 3)) : 3 + Math.min(1, Math.floor(detail * 2));
      const flower = FLOWER_TINTS[index];
      tint[0] = flower[0];
      tint[1] = flower[1];
      tint[2] = flower[2];
      return;
    }
    worldGen.climate(worldX, worldZ, climateScratch);
    worldGen.biomeWeights(climateScratch.temperature, climateScratch.moisture, weightScratch);
    let red = 0;
    let green = 0;
    let blue = 0;
    let total = 0;
    const perBiome = TINTS[type];
    for (let biome = 0; biome < 5; biome++) {
      const weight = weightScratch[biome];
      if (weight < 0.02) continue;
      const variants = perBiome[biome];
      const choice = variants[Math.min(variants.length - 1, Math.floor(variant * variants.length))];
      red += choice[0] * weight;
      green += choice[1] * weight;
      blue += choice[2] * weight;
      total += weight;
    }
    const normaliser = total > 0 ? 1 / total : 1;
    tint[0] = red * normaliser;
    tint[1] = green * normaliser;
    tint[2] = blue * normaliser;
  }

  /**
   * The tint sweep of a scatter instance at (worldX, worldZ) into output at offset: the slot plus the
   * weight (worldgen.faceOverlay's x) and the sweep phase (its y); zeros outside a tint-sweep overlay.
   */
  function computeSweep(worldX, worldZ, output, offset) {
    output[offset] = 0;
    output[offset + 1] = 0;
    if (overlaySample === null) return;
    worldGen.overlayAt(worldX, worldZ, overlaySample);
    const overlay = overlaySample.overlay;
    if (overlay === null || overlay.tintSweep === null) return;
    output[offset] = overlay.tintSweep.slot + Math.min(overlaySample.weight, OVERLAY_SWEEP_WEIGHT_MAX);
    output[offset + 1] = overlaySample.sweepPhase;
  }

  /**
   * Vegetation for a chunk, grouped by type. Regions: header (per type: count, start, minY,
   * maxY, maxScaleY, maxScaleXZ), placements (x, y, z LOCAL to the chunk origin, rotation Y),
   * scales (x, y, z), linear colour tints (r, g, b) and tint sweeps (the overlay's sweep slot plus
   * its weight, and the sweep phase in metres; both 0 outside a tint-sweep overlay).
   */
  function* buildScatter(job, output) {
    const raw = worldGen.scatterChunk(job.cx, job.cz, job.density);
    yield;
    const stride = worldGen.SCATTER_STRIDE;
    const total = Math.min(Math.floor(raw.length / stride), maxInstances);
    typeCounts.fill(0);
    for (let index = 0; index < total; index++) {
      const type = raw[index * stride + 5] | 0;
      if (type >= 0 && type < typeCount) typeCounts[type]++;
    }
    let start = 0;
    for (let type = 0; type < typeCount; type++) {
      const header = type * 6;
      output[header] = typeCounts[type];
      output[header + 1] = start;
      output[header + 2] = 1e9;
      output[header + 3] = -1e9;
      output[header + 4] = 0;
      output[header + 5] = 0;
      typeCursor[type] = start;
      start += typeCounts[type];
    }
    const scaleOffset = headerFloats + maxInstances * 4;
    const tintOffset = scaleOffset + maxInstances * 3;
    const sweepOffset = tintOffset + maxInstances * 3;
    const originX = job.cx * chunkSize;
    const originZ = job.cz * chunkSize;
    for (let index = 0; index < total; index++) {
      const base = index * stride;
      const type = raw[base + 5] | 0;
      if (type < 0 || type >= typeCount) continue;
      const localX = raw[base];
      const groundY = raw[base + 1];
      const localZ = raw[base + 2];
      const variant = raw[base + 6];
      const slot = typeCursor[type]++;
      computeScale(type, raw[base + 3], variant);
      const baseY = groundY - SINK[type] * scale[1];
      const placement = headerFloats + slot * 4;
      output[placement] = localX;
      output[placement + 1] = baseY;
      output[placement + 2] = localZ;
      output[placement + 3] = raw[base + 4];
      const scaleSlot = scaleOffset + slot * 3;
      output[scaleSlot] = scale[0];
      output[scaleSlot + 1] = scale[1];
      output[scaleSlot + 2] = scale[2];
      computeTint(type, variant, originX + localX, originZ + localZ);
      const brightness = 0.88 + 0.24 * scale[3];
      const tintSlot = tintOffset + slot * 3;
      output[tintSlot] = tint[0] * brightness;
      output[tintSlot + 1] = tint[1] * brightness;
      output[tintSlot + 2] = tint[2] * brightness;
      computeSweep(originX + localX, originZ + localZ, output, sweepOffset + slot * 2);
      const header = type * 6;
      if (baseY < output[header + 2]) output[header + 2] = baseY;
      if (baseY > output[header + 3]) output[header + 3] = baseY;
      if (scale[1] > output[header + 4]) output[header + 4] = scale[1];
      const horizontal = scale[0] > scale[2] ? scale[0] : scale[2];
      if (horizontal > output[header + 5]) output[header + 5] = horizontal;
    }
  }

  return { vertexCount, buildMesh, buildScatter };
}

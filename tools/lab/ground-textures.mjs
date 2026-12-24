// node tools/lab/ground-textures.mjs [--out dist/ground-textures]
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { deflateSync } from 'node:zlib';
import {
  GROUND_TEXTURE_INFO as info, GROUND_TEXTURE_LAYERS as layers, GROUND_TEXTURE_SIZE as size,
  buildGroundTextureData,
} from '../../src/render/groundTextureData.js';

const { values: { out } } = parseArgs({ options: { out: { type: 'string' } } });
const pixels = size * size;
const channels = 'RGBA';
const names = ['grass', 'rock', 'sand', 'snow', 'soil', 'flowers', 'macro'];
const metres = [4, 8, 4, 8, 4, 4, 1024];
const deviations = [[0.10, 0.14], [0.10, 0.15], [0.04, 0.07], [0.03, 0.05], [0.10, 0.14]];

function check(pass, message) {
  console.log(pass ? 'PASS' : 'FAIL', message);
  if (!pass) process.exitCode = 1;
}

function build() {
  const start = performance.now();
  const generator = buildGroundTextureData(size);
  let step = generator.next();
  let yields = 0;
  while (!step.done) {
    yields++;
    step = generator.next();
  }
  const ms = performance.now() - start;
  const data = step.value;
  return { data, ms, yields, digest: createHash('sha256').update(data).digest('hex') };
}

function stats(tile, c) {
  let sum = 0, squares = 0, min = 255, max = 0;
  for (let i = c; i < tile.length; i += 4) {
    const value = tile[i];
    sum += value;
    squares += value * value;
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  const mean = sum / pixels;
  return { mean: mean / 255, deviation: Math.sqrt(squares / pixels - mean * mean) / 255, min, max };
}

// The wrap is one more step, not a duplicated row. Compare its mean absolute step
// to the strongest parallel interior step, separately for each channel and axis.
function seamRatio(tile, across, along) {
  let worst = 0;
  for (let c = 0; c < 4; c++) {
    let inside = 0;
    for (let line = 1; line <= size; line++) {
      const start = (line - 1) * across + c;
      const offset = line === size ? -(size - 1) * across : across;
      let step = 0;
      for (let j = 0, i = start; j < size; j++, i += along) {
        step += Math.abs(tile[i + offset] - tile[i]);
      }
      if (line < size) inside = Math.max(inside, step);
      else if (step) worst = Math.max(worst, step / inside);
    }
  }
  return worst;
}

function difference(tile, i, coordinate, stride) {
  const next = i + (coordinate === size - 1 ? 1 - size : 1) * stride;
  const prev = i - (coordinate === 0 ? 1 - size : 1) * stride;
  return tile[next] - tile[prev];
}

function checkSlopes(tile, name, { heightRange, tileMetres, slopeLimit }) {
  // Two independently rounded A bytes give up to one byte of error in
  // their difference. Converting to slope bytes adds half a byte at most.
  const scale = heightRange * size / (4 * tileMetres * slopeLimit);
  const tolerance = 0.5 + scale;
  const expected = delta => Math.min(255, Math.max(0, 127.5 + scale * delta));
  let error = 0, clipped = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const g = tile[i + 1], b = tile[i + 2];
      const du = difference(tile, i + 3, x, 4);
      const dv = difference(tile, i + 3, y, 4 * size);
      error = Math.max(error, Math.abs(g - expected(du)), Math.abs(b - expected(dv)));
      if (g === 0 || g === 255 || b === 0 || b === 255) clipped++;
    }
  }
  check(scale > 0 && error <= tolerance + 1e-9 && clipped < pixels * 0.01,
    `${name} max slope error=${error.toFixed(3)}/${tolerance.toFixed(3)} bytes clipped=${(100 * clipped / pixels).toFixed(3)}%`);
}

function checkLayer(tile, name, layer) {
  const u = seamRatio(tile, 4, 4 * size);
  const v = seamRatio(tile, 4 * size, 4);
  check(u <= 1 && v <= 1, `${name} seams/interior u=${u.toFixed(3)} v=${v.toFixed(3)}`);
  if (name === 'macro') {
    for (let c = 0; c < 4; c++) {
      const { min, max, mean } = stats(tile, c);
      check(min === 0 && max === 255 && Math.abs(mean - 0.5) <= 0.02,
        `macro ${channels[c]} mean=${mean.toFixed(4)} range=${min}..${max}`);
    }
  } else if (name === 'flowers') {
    const { mean, min, max } = stats(tile, 0);
    check(mean >= 0.18 && mean <= 0.30 && min === 0 && max === 255,
      `flowers coverage=${(100 * mean).toFixed(2)}% range=${min}..${max}`);
  } else {
    const { mean, deviation } = stats(tile, 0);
    const [low, high] = deviations[layer];
    const { min, max } = stats(tile, 3);
    check(Math.abs(mean - 0.5) <= 0.01 && deviation >= low && deviation <= high && min === 0 && max === 255,
      `${name} R mean=${mean.toFixed(4)} sd=${deviation.toFixed(4)} A=${min}..${max}`);
    checkSlopes(tile, name, info[layer]);
  }
}

// PNG chunks use CRC-32. Keep the writer compatible with Node 20 as well.
const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let bit = 0; bit < 8; bit++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
  return n;
});

function chunk(type, data) {
  const bytes = Buffer.alloc(12 + data.length);
  bytes.writeUInt32BE(data.length, 0);
  bytes.write(type, 4);
  bytes.set(data, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < bytes.length - 4; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255];
  bytes.writeUInt32BE(~crc >>> 0, bytes.length - 4);
  return bytes;
}

function writePng(name, tile, components, repeats) {
  const width = size * repeats;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(width, 4);
  header[8] = 8;
  header[9] = components === 3 ? 2 : 0;
  const stride = size * components;
  const rows = Buffer.alloc(width * (1 + repeats * stride));
  for (let y = 0; y < width; y++) {
    const start = (y % size) * stride;
    const row = tile.subarray(start, start + stride);
    const offset = y * (1 + repeats * stride) + 1; // Filter byte stays zero.
    for (let x = 0; x < repeats; x++) rows.set(row, offset + x * stride);
  }
  writeFileSync(join(out, name + '.png'), Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0)),
  ]));
}

// Tints from worldgen's meadow, mountain and dune palettes. Display v pointing up.
const tints = [0x8fb45a, 0x8d8b92, 0xe9c98f, 0xc9d6e8, 0x9a7b52, 0x5b7a3f, 0x7f9a4e];
const petals = [0xe58fa6, 0xf2c94c, 0xa58fd8];
function preview(tile, name, layer) {
  for (let c = 0; c < 4; c++) {
    const bytes = Buffer.alloc(pixels);
    for (let p = 0; p < pixels; p++) bytes[p] = tile[4 * p + c];
    writePng(name + '-' + channels[c], bytes, 1, 1);
  }
  const lit = Buffer.alloc(3 * pixels);
  const { slopeLimit, tileMetres } = info[layer];
  const elevation = 35 * Math.PI / 180;
  const up = Math.sin(elevation), side = Math.cos(elevation) / Math.SQRT2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const r = tile[i] / 255, g = tile[i + 1] / 255, b = tile[i + 2] / 255;
      let du = (2 * g - 1) * slopeLimit, dv = (2 * b - 1) * slopeLimit;
      let brightness = 0.55 + 0.9 * r;
      let mask = 0;
      const petal = petals[Math.floor(tile[i + 1] * 3 / 256)];
      if (name === 'flowers' || name === 'macro') {
        // These two layers do not store slopes. Light flower height and the
        // macro ridges as illustrative relief, mixing the other noises as tint.
        const flowers = name === 'flowers';
        const channel = flowers ? 3 : 2;
        const scale = (flowers ? 0.012 : 8) * size / (2 * tileMetres * 255);
        du = difference(tile, i + channel, x, 4) * scale;
        dv = difference(tile, i + channel, y, 4 * size) * scale;
        mask = flowers ? r : 0;
        brightness = flowers ? 1 + mask * (b - 0.5) : 0.35 + 0.7 * r + 0.4 * g + 0.2 * tile[i + 3] / 255;
      }
      const diffuse = Math.max(0, (up + side * (du - dv)) / Math.sqrt(1 + du * du + dv * dv));
      const gain = Math.sqrt(brightness * (0.22 + 0.78 * diffuse / up));
      const index = ((size - 1 - y) * size + x) * 3;
      for (let c = 0; c < 3; c++) {
        const shift = (2 - c) * 8;
        const base = (tints[layer] >> shift) & 255;
        const tint = base + mask * (((petal >> shift) & 255) - base);
        lit[index + c] = Math.min(255, Math.round(tint * gain));
      }
    }
  }
  writePng(name + '-lit', lit, 3, 3);
}

const first = build(), second = build();
const layout = names.every((name, i) => layers[name] === i && info[i].tileMetres === metres[i]);
check(layout && size === 512 && first.data instanceof Uint8Array && first.data.length === pixels * 4 * names.length,
  `layout ${size}x${size}x${names.length} bytes=${first.data.length} tiles=${names.map((_, i) => info[i].tileMetres).join('/')} m`);
check(first.digest === second.digest, `SHA-256 x2 ${first.digest}` + (first.digest === second.digest ? '' : ' vs ' + second.digest));
check(Math.max(first.ms, second.ms) < 3000 && Math.min(first.yields, second.yields) > 0,
  `build ${first.ms.toFixed(1)}/${second.ms.toFixed(1)} ms yields=${first.yields}/${second.yields}`);
if (out) mkdirSync(out, { recursive: true });
for (const [layer, name] of names.entries()) {
  const tile = first.data.subarray(layer * pixels * 4, (layer + 1) * pixels * 4);
  checkLayer(tile, name, layer);
  if (out) preview(tile, name, layer);
}

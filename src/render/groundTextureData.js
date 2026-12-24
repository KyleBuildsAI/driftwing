// Packed in shader layer order. On the first five layers heightRange is the
// vertical distance in metres from A=0 to A=1, slopeLimit is metres per metre.
export const GROUND_TEXTURE_SIZE = 512;
export const GROUND_TEXTURE_LAYERS = Object.freeze({
  grass: 0, rock: 1, sand: 2, snow: 3, soil: 4, flowers: 5, macro: 6,
});
export const GROUND_TEXTURE_INFO = Object.freeze([
  { tileMetres: 4, slopeLimit: 1.15, heightRange: 0.027 },
  { tileMetres: 8, slopeLimit: 2.5, heightRange: 0.29 },
  { tileMetres: 4, slopeLimit: 0.42, heightRange: 0.013 },
  { tileMetres: 8, slopeLimit: 0.3, heightRange: 0.12 },
  { tileMetres: 4, slopeLimit: 1, heightRange: 0.038 },
  { tileMetres: 4, slopeLimit: 0 },
  { tileMetres: 1024, slopeLimit: 0 },
].map(Object.freeze));

function saturate(x) {
  return Math.max(0, Math.min(1, x));
}

function byte(x) {
  return Math.round(255 * saturate(x));
}

function smooth(x) {
  return x * x * (3 - 2 * x);
}

function ramp(x) {
  return smooth(saturate(x));
}

function fraction(x) {
  return x - Math.floor(x);
}

// A near-sine in turns. Keep even the last bit of the result independent
// of the host's transcendental math library.
function wave(turns) {
  const x = 2 * fraction(turns + 0.5) - 1;
  const y = 4 * x * (1 - Math.abs(x));
  return y * (0.775 + 0.225 * Math.abs(y));
}

function hash(i) {
  i = Math.imul(i ^ (i >>> 16), 0x7feb352d);
  i = Math.imul(i ^ (i >>> 15), 0x846ca68b);
  return ((i ^ (i >>> 16)) >>> 0) / 4294967296;
}

function sequence(seed) {
  let i = seed;
  return () => hash(i = (i + 0x9e3779b9) | 0);
}

// Periodic gradient noise in tile coordinates. Duplicate the first gradient
// along each edge so the inner loop can look up all four corners directly.
function noise(seed, columns, rows = columns) {
  const stride = columns + 1;
  const gx = new Float64Array(stride * (rows + 1));
  const gy = new Float64Array(gx.length);
  for (let j = 0; j <= rows; j++) {
    for (let i = 0; i <= columns; i++) {
      const angle = hash(seed * 65536 + (j % rows) * columns + i % columns);
      gx[j * stride + i] = wave(angle);
      gy[j * stride + i] = wave(angle + 0.25);
    }
  }
  return (u, v) => {
    const x = fraction(u) * columns;
    const y = fraction(v) * rows;
    const i = Math.floor(x);
    const j = Math.floor(y);
    const a = j * stride + i;
    const b = a + stride;
    const dx = x - i;
    const dy = y - j;
    const sx = smooth(dx);
    const sy = smooth(dy);
    const lo = (gx[a] * dx + gy[a] * dy) * (1 - sx) + (gx[a + 1] * (dx - 1) + gy[a + 1] * dy) * sx;
    const hi = (gx[b] * dx + gy[b] * (dy - 1)) * (1 - sx) + (gx[b + 1] * (dx - 1) + gy[b + 1] * (dy - 1)) * sx;
    return 1.5 * (lo + (hi - lo) * sy);
  };
}

// Distance to a joint, from the two closest jittered cell centres. Copy the
// outer ring so even the diagonal neighbours agree across the tile corners.
function joints(seed, columns, rows) {
  const stride = columns + 2;
  const px = new Float64Array(stride * (rows + 2));
  const py = new Float64Array(px.length);
  for (let y = 0; y <= rows + 1; y++) {
    for (let x = 0; x <= columns + 1; x++) {
      const id = seed * 65536 + 2 * ((y % rows) * columns + x % columns);
      px[y * stride + x] = x - 0.9 + 0.8 * hash(id);
      py[y * stride + x] = y - 0.9 + 0.8 * hash(id + 1);
    }
  }
  return (u, v) => {
    const x = fraction(u) * columns;
    const y = fraction(v) * rows;
    const start = Math.floor(x) + Math.floor(y) * stride;
    let first = 10;
    let second = 10;
    for (let j = start; j <= start + 2 * stride; j += stride) {
      for (let i = j; i < j + 3; i++) {
        const dx = px[i] - x;
        const dy = py[i] - y;
        const d = dx * dx + dy * dy;
        second = Math.min(second, Math.max(first, d));
        first = Math.min(first, d);
      }
    }
    return Math.sqrt(second) - Math.sqrt(first);
  };
}

function* raster(size, paint) {
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) paint(y * size + x, x / size, y / size);
    yield;
  }
}

function* grass(size, height, shade) {
  const tufts = noise(1, 13);
  const thatch = noise(2, 52);
  const lay = noise(3, 6);
  yield* raster(size, (i, u, v) => {
    const base = 0.18 * tufts(u, v) + 0.12 * thatch(u, v) + 0.06 * hash(i);
    height[i] = base;
    shade[i] = base + 0.1 * hash(i + 834732);
  });

  const random = sequence(4);
  const scale = size / GROUND_TEXTURE_SIZE;
  for (let clump = 0; clump < 2600; clump++) {
    const u = random();
    const v = random();
    const direction = lay(u, v) + 0.4 * random();
    const growth = tufts(u, v);
    const count = 8 + 8 * random() + 5 * growth;
    for (let blade = 0; blade < count; blade++) {
      const turn = direction + 0.62 * (random() - 0.5);
      const dx = wave(turn);
      const dy = wave(turn + 0.25);
      const x0 = u * size + (random() - 0.5) * 13 * scale;
      const y0 = v * size + (random() - 0.5) * 13 * scale;
      const length = (5 + 10 * random()) * scale;
      const width = (0.9 + 0.95 * random()) * scale;
      const bend = (random() - 0.5) * 3.4 * scale;
      const rise = 0.36 + 0.45 * random() + 0.22 * growth;
      const light = 0.24 + 0.17 * random() + (random() < 0.045 ? 0.24 : 0);
      const pad = width + Math.abs(bend);
      const left = Math.floor(x0 + Math.min(0, dx * length) - pad);
      const right = x0 + Math.max(0, dx * length) + pad;
      const bottom = Math.floor(y0 + Math.min(0, dy * length) - pad);
      const top = y0 + Math.max(0, dy * length) + pad;
      for (let y = bottom; y <= top; y++) {
        const row = ((y + size) % size) * size;
        for (let x = left; x <= right; x++) {
          const t = ((x - x0) * dx + (y - y0) * dy) / length;
          if (t < 0 || t >= 1) continue;
          const across = (y - y0) * dx - (x - x0) * dy - 4 * bend * t * (1 - t);
          const edge = Math.abs(across) / (width * (1 - t * t));
          if (edge >= 1) continue;
          const i = row + (x + size) % size;
          const h = rise * (0.32 + t * (1.9 - 1.45 * t)) * (1 - edge * edge);
          // Only the upper blade contributes colour at a crossing.
          if (h > height[i]) {
            height[i] = h;
            shade[i] = 0.5 * h + (light + 0.17 * t) * (1 - 0.7 * edge);
          }
        }
      }
    }
    if (clump % 4 === 0) yield;
  }
}

function* rock(size, height, shade) {
  const fold = noise(5, 3, 4);
  const bulge = noise(6, 7, 10);
  const fracture = joints(7, 8, 4);
  const chips = joints(8, 23, 35);
  const scree = joints(9, 79, 96);
  const weather = noise(10, 24, 42);
  const grit = noise(11, 107, 134);
  const bedding = noise(12, 9, 72);
  // Each bed gets its own thickness, hardness and inset shelf. The same
  // warped boundaries apply to both sides of each contact.
  const beds = 15;
  const cuts = Array.from({ length: beds }, (_, k) => 0.8 * hash(1341 + k) - 0.4);
  yield* raster(size, (i, u, v) => {
    const w = weather(u, v);
    const g = grit(u, v);
    const b = bulge(u, v);
    const f = fold(u, v);
    const lamina = bedding(u, v);
    const y = beds * v + 0.86 * f + 0.28 * b + 0.095 * w + 0.038 * g;
    let k = Math.floor(y);
    if (y < k + cuts[(k + beds) % beds]) k--;
    else if (y >= k + 1 + cuts[(k + 1 + beds) % beds]) k++;
    const bed = (k + beds) % beds;
    const start = cuts[bed];
    const t = (y - k - start) / (1 + cuts[(bed + 1) % beds] - start);
    const hardness = hash(2862 + bed);
    const edge = Math.min(t, 1 - t);
    const ledge = ramp(edge * (6 + 7 * hardness));
    const step = ramp((t - 0.2 - 0.52 * hash(bed + 58) + 0.11 * w) * 15);
    const band = (0.39 + 0.35 * hardness + 0.15 * step - 0.24 * t + 0.19 * b) * ledge;

    // Joints run through several beds. Smaller fractures bevel the faces,
    // while a scattering of broken fragments collects in the recesses.
    const x = u + 0.065 * f + 0.027 * b + 0.008 * w + 0.002 * g;
    const gap = fracture(x, v + 0.048 * b + 0.009 * w);
    const split = (1 - ramp(gap * 16)) * ramp(0.78 + b + 0.4 * w);
    const chip = chips(u + 0.006 * w, v + 0.005 * g);
    const facet = Math.min(0.48, 0.82 * chip);
    const rubble = Math.min(0.7, scree(u, v)) * (1 - 0.83 * ledge);
    const h = band + 0.49 * b + 0.29 * f + 0.22 * w + 0.09 * g + 0.13 * lamina
      - 0.55 * split + 0.42 * facet + 0.54 * rubble;
    height[i] = h;
    shade[i] = 0.57 * h + 0.26 * hardness + 0.17 * lamina + 0.2 * g + 0.16 * hash(i) - 0.18 * split;
  });
}

function* sand(size, height, shade) {
  const wind = noise(13, 4, 5);
  const curl = noise(14, 9, 6);
  const patch = noise(15, 5, 4);
  const dune = noise(16, 4, 7);
  const grit = noise(17, 93);
  yield* raster(size, (i, u, v) => {
    const d = dune(u, v);
    const a = 30 * v + 0.76 * wind(u, v) + 0.23 * curl(u, v);
    const b = a + 4 * v + 2 * u + 0.64 * d;
    // Interpolate two wave trains in quadrature. Opposing phases cancel
    // locally, creating forks and genuine ends without a discontinuity.
    const mix = ramp(0.43 + 1.18 * patch(u, v));
    const s = wave(a) * (1 - mix) + wave(b) * mix;
    const c = wave(a + 0.25) * (1 - mix) + wave(b + 0.25) * mix;
    const ripple = s * (1 - 0.68 * c + 0.12 * (4 * c * c - 1));
    const grain = hash(i + 906123) - 0.5;
    const fine = grit(u, v);
    height[i] = ripple * (0.85 + 0.28 * d) + 0.68 * d + 0.095 * grain + 0.08 * fine;
    shade[i] = 0.48 * ripple + 0.46 * d + 0.41 * grain + 0.24 * fine;
  });
}

function* snow(size, height, shade) {
  const drift = noise(18, 3, 8);
  const crust = noise(19, 5, 17);
  const flute = noise(20, 14, 51);
  const powder = noise(21, 102);
  const wind = noise(22, 4);
  yield* raster(size, (i, u, v) => {
    const w = wind(u, v);
    const y = v + 0.07 * w;
    const d = drift(u, y);
    const c = crust(u, y + 0.018 * d);
    const f = flute(u, y + 0.01 * c);
    const p = powder(u, v);
    const grain = hash(i + 283451) - 0.5;
    const lip = ramp(10 * (c + 0.15 * f + 0.14 * d - 0.22));
    height[i] = d + 0.42 * c + 0.21 * lip + 0.095 * f + 0.026 * p + 0.023 * grain;
    shade[i] = 0.71 * d + 0.29 * w + 0.34 * c + 0.16 * lip + 0.12 * f + 0.08 * p + 0.12 * grain;
  });
}

function* soil(size, height, shade) {
  const earth = noise(23, 7);
  const clods = noise(24, 21);
  const crumbs = noise(25, 67);
  const split = joints(26, 11, 13);
  const gravel = noise(27, 154);
  yield* raster(size, (i, u, v) => {
    const e = earth(u, v);
    const c = clods(u, v);
    const d = crumbs(u, v);
    const g = gravel(u, v);
    const grain = hash(i + 327380) - 0.5;
    const gap = split(u + 0.018 * c + 0.005 * d, v + 0.014 * e + 0.005 * g);
    const crack = (1 - ramp(gap * 12)) * ramp(0.4 + 1.6 * c - e);
    const base = 0.39 * e + 0.27 * c + 0.19 * d + 0.12 * g + 0.09 * grain - 0.31 * crack;
    height[i] = base;
    shade[i] = base + 0.09 * grain + 0.08 * g - 0.24 * crack;
  });

  const random = sequence(28);
  for (let stone = 0; stone < 4900; stone++) {
    const cx = size * random();
    const cy = size * random();
    const r = random();
    const radius = size * (0.01 + 0.08 * r * r * r) / 8;
    const aspect = 1 + 0.76 * random();
    const turn = random();
    const dx = wave(turn) / radius;
    const dy = wave(turn + 0.25) / radius;
    const angular = random() < 0.46;
    const dent = random() < 0.13;
    const rise = (0.23 + 0.58 * r) * (0.48 + random() * 0.57) * (dent ? -0.55 : 1);
    const tint = dent ? -0.22 : 0.76 * random() - 0.12;
    const extent = radius * 1.24;
    for (let y = Math.floor(cy - extent); y <= cy + extent; y++) {
      const row = ((y + size) % size) * size;
      for (let x = Math.floor(cx - extent); x <= cx + extent; x++) {
        const a = (x - cx) * dx - (y - cy) * dy;
        const b = ((y - cy) * dx + (x - cx) * dy) * aspect;
        const d = angular
          ? Math.max(Math.abs(a + b * 0.22), Math.abs(b - a * 0.21), Math.abs(b + a * 0.87) * 0.81)
          : Math.sqrt(a * a + b * b);
        if (d >= 1.24) continue;
        const i = row + (x + size) % size;
        const face = angular ? Math.min(0.85 + 0.16 * a, 2.1 * (1 - d)) : 1 - d * d;
        const rim = 1 - ramp(Math.abs(d - 1) / 0.24);
        height[i] += rise * Math.max(0, face) - 0.09 * rim;
        shade[i] += tint * ramp(4 * (1 - d)) - 0.25 * rim;
      }
    }
    if (stone % 32 === 0) yield;
  }
}

function* flowers(size, data, offset, nearest) {
  const random = sequence(29);
  nearest.fill(Infinity);
  // Give each head a single palette draw. A nearer head owns all four
  // channels in an overlap, even along the soft edge of a petal.
  for (let group = 0; group < 152; group++) {
    const x0 = random();
    const y0 = random();
    const spread = 0.047 + 0.082 * random();
    const count = 4 + 11 * random();
    for (let head = 0; head < count; head++) {
      const cx = size * fraction(x0 + spread * (random() - random()));
      const cy = size * fraction(y0 + spread * (random() - random()));
      const r = size * (0.02 + 0.04 * random()) / 4;
      const colour = byte(random());
      const petals = 5 + Math.floor(4 * random());
      const angle = random();
      const rise = 0.57 + 0.43 * random();
      for (let y = Math.floor(cy - r); y <= cy + r; y++) {
        const row = ((y + size) % size) * size;
        for (let x = Math.floor(cx - r); x <= cx + r; x++) {
          const i = row + (x + size) % size;
          const d2 = (x - cx) * (x - cx) + (y - cy) * (y - cy);
          if (d2 >= r * r || d2 >= nearest[i]) continue;
          const d = Math.sqrt(d2);
          const a = (x - cx) / (d || 1);
          const b = (y - cy) / (d || 1);
          // Raise the unit direction to the petal count as a complex
          // number. Its real part traces the lobes with no angle lookup.
          let re = wave(angle);
          let im = wave(angle + 0.25);
          for (let j = 0; j < petals; j++) {
            const next = re * a - im * b;
            im = im * a + re * b;
            re = next;
          }
          const mask = byte(ramp((0.86 + 0.14 * re) * r - d + 0.35));
          if (!mask) continue;
          const centre = 1 - ramp((d / r - 0.2) * 7);
          const p = offset + 4 * i;
          nearest[i] = d2;
          data[p] = mask;
          data[p + 1] = colour;
          data[p + 2] = byte(0.59 + 0.23 * d / r + 0.14 * re - 0.33 * centre);
          data[p + 3] = byte(rise * (0.81 + 0.19 * centre - 0.32 * d / r + 0.09 * re));
        }
      }
    }
    yield;
  }
}

// Centre the modulation independently of the height range. In particular
// a rare deep crack should not set the contrast for the whole tile.
function* statistics(values) {
  let sum = 0;
  let squares = 0;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const x = values[i];
    sum += x;
    squares += x * x;
    min = Math.min(min, x);
    max = Math.max(max, x);
    if (i % 4096 === 0) yield;
  }
  const mean = sum / values.length;
  const deviation = Math.sqrt(Math.max(0, squares / values.length - mean * mean));
  return { mean, deviation, min, max };
}

function* macro(size, data, offset, values) {
  for (let channel = 0; channel < 4; channel++) {
    const n = [4, 11, 8, 40][channel];
    const seed = 30 + 6 * channel;
    const broad = noise(seed, n, channel === 2 ? 19 : n);
    const medium = noise(seed + 1, Math.round(1.41 * n));
    const small = noise(seed + 2, n * 4);
    const fine = noise(seed + 3, Math.round(2.53 * n));
    const warpU = noise(seed + 4, Math.ceil(n * 0.7));
    const warpV = noise(seed + 5, Math.ceil(n * 0.7));
    yield* raster(size, (i, u, v) => {
      // Integer combinations of u and v rotate successive octaves while
      // still mapping a step of one tile to whole lattice periods.
      const x = u + 0.43 * warpU(u, v) / n;
      const y = v + 0.43 * warpV(u, v) / n;
      const a = broad(x, y);
      const b = medium(x + y, y - x);
      const c = small(x, y);
      const d = fine(3 * x - y, x + 3 * y);
      values[i] = channel === 2
        ? -Math.abs(a + 0.41 * b + 0.19 * c) + 0.12 * d
        : a + 0.5 * b + 0.25 * c + 0.125 * d;
    });
    const { mean, deviation } = yield* statistics(values);
    const gain = 0.21 / (deviation || 1);
    yield* raster(size, i => {
      data[offset + i * 4 + channel] = byte(0.5 + gain * (values[i] - mean));
    });
  }
}

function* surface(size, data, layer, height, shade, contrast) {
  const { tileMetres, slopeLimit, heightRange } = GROUND_TEXTURE_INFO[layer];
  const { mean, deviation } = yield* statistics(shade);
  const { min, max } = yield* statistics(height);
  const gain = contrast / (deviation || 1);
  const span = 1 / (max - min || 1);
  // Differentiate before quantizing A to keep shallow slopes smooth.
  const slope = span * heightRange * size / (2 * tileMetres * slopeLimit);
  let p = layer * size * size * 4;
  for (let y = 0; y < size; y++) {
    const up = ((y + 1) % size) * size;
    const down = ((y + size - 1) % size) * size;
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const du = height[x === size - 1 ? i - x : i + 1] - height[x === 0 ? i + size - 1 : i - 1];
      const dv = height[up + x] - height[down + x];
      data[p++] = byte(0.5 + gain * (shade[i] - mean));
      data[p++] = byte(0.5 + 0.5 * slope * du);
      data[p++] = byte(0.5 + 0.5 * slope * dv);
      data[p++] = byte((height[i] - min) * span);
    }
    yield;
  }
}

export function* buildGroundTextureData(size = GROUND_TEXTURE_SIZE) {
  const pixels = size * size;
  const data = new Uint8Array(4 * pixels * GROUND_TEXTURE_INFO.length);
  const height = new Float64Array(pixels);
  const shade = new Float64Array(pixels);
  const surfaces = [grass, rock, sand, snow, soil];
  const contrast = [0.12, 0.125, 0.055, 0.04, 0.12];
  for (let layer = 0; layer < surfaces.length; layer++) {
    yield* surfaces[layer](size, height, shade);
    yield* surface(size, data, layer, height, shade, contrast[layer]);
  }
  yield* flowers(size, data, GROUND_TEXTURE_LAYERS.flowers * pixels * 4, height);
  yield* macro(size, data, GROUND_TEXTURE_LAYERS.macro * pixels * 4, shade);
  return data;
}

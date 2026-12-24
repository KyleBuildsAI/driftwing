# Ground upgrade contract

The ground of version 2 changes from flat-shaded, single-colour triangles to a smooth, detailed surface.
This contract fixes the data, the files and the checks, so the parts can be built side by side.

The owner's words (2026-12-24): "I'd like to see the graphics improved, especially like the low poly
floor."

## 1. Rules that never change

1. The shape of the ground stays exactly as it is. `heightAt` and `groundHeight` return the same bits for
   the same seed. `groundHeight` stays the height of the LOD0 mesh's own two triangles per quad, split from
   (i+1, j) to (i, j+1). Physics, collisions, spawns, plants and saved journals do not notice this upgrade.
2. The same seed builds the same mesh, byte for byte, in the terrain worker and on the main thread.
3. Everything stays procedural: no image or audio files, nothing downloaded.
4. Version 1 (`public/v1`) is frozen and is not touched.
5. The render origin moves on a 4096 m grid on all three axes. A pattern the shader takes from the world
   position must repeat exactly after 4096 m along x, y and z.
6. No allocation per frame. Everything created is disposed again, and the GPU memory comes back.
7. 0 console errors and 0 warnings on WebGPU and on WebGL2.
8. Colours stay today's colours: the same palettes, stamp paints and overlay palettes, only blended
   softly. The planet map and the far ground keep reading `worldgen.faceColor`, which stays as it is.
9. three.js stays 0.184.0, imported only as `three/webgpu`, `three/tsl` and `three/addons/...`.

## 2. Files

| File | Part |
| --- | --- |
| `src/world/chunkMeshLayout.js` (new, pure) | A |
| `src/world/groundBlend.js` (new, pure) | A |
| `src/world/chunkBuilder.js`, `src/world/terrain.worker.js`, `src/world/terrain.js` | A |
| `src/world/overlays.js` (stripe slot and the 4-colour limit only) | A |
| `src/dev/legacyChunkMesh.js` (new: the old mesher, frozen, for the labs only) | A |
| `src/dev/terrainChecks.js`, `src/dev/terrainTest.js`, `tools/lab/terrain.mjs` | A |
| `src/render/groundTextureData.js` (new, pure), `src/render/groundTextures.worker.js` (new), `src/render/groundTextures.js` (new), `tools/lab/ground-textures.mjs` (new) | B |
| `src/render/groundShading.js` | lead |

`src/world/worldgen.js` changes as little as possible (another branch edits it): only additions to the
returned object. `src/world/groundSurfaces.js` is something else (landable tops) and is not touched.

## 3. Mesh data (part A)

`src/world/chunkMeshLayout.js` is pure (no DOM, no three.js) and is the only place that knows the layout:

```js
chunkVertexCount(resolution)          // (resolution + 1)^2 + 4 * (resolution + 1)
chunkIndexCount(resolution)           // resolution^2 * 6 + resolution * 24
chunkMeshBytes(resolution)            // chunkVertexCount * 48
chunkMeshViews(buffer, resolution)    // the typed-array views below, over one ArrayBuffer
buildChunkIndices(resolution)         // Uint16Array, the same for every chunk of a LOD
```

One mesh is ONE ArrayBuffer, V = vertex count:

| Offset | View | three.js attribute | Type | Content |
| --- | --- | --- | --- | --- |
| 0 | `positions` | `position` | Float32 x 3 | chunk-local metres |
| 12 V | `overlays` | `overlay` | Float32 x 4 | section 4.6 |
| 28 V | `normals` | `normal` | Int16 x 4, normalized | smooth unit normal; w = 0 |
| 36 V | `groundColors` | `groundColor` | Uint8 x 4, normalized | rgb = square root of the linear ground colour; w = flowers 0..1 |
| 40 V | `groundRocks` | `groundRock` | Uint8 x 4, normalized | rgb = square root of the linear rock colour; w = cavity (0.5 flat, 1 hollow, 0 crest) |
| 44 V | `groundWeights` | `groundWeights` | Uint8 x 4, normalized | grass, sand, snow, rock; soil is what is missing to 1 (the four never add up to more than 255) |

Vertex order: the surface lattice row by row (`j * (resolution + 1) + i`, i along x, j along z), then the
skirt bottoms: north (z = 0), west (x = 0), south (z = 256), east (x = 256), each `resolution + 1` vertices
with x or z growing.

Index order: surface quads row by row, `[v(i,j), v(i,j+1), v(i+1,j)]` and `[v(i+1,j), v(i,j+1), v(i+1,j+1)]`,
then the skirt quads in the same side order, facing outward as today. Skirt quads share the surface edge
vertices as their top.

Skirt bottoms copy every attribute of the edge vertex above them (normal, colours, weights, overlay), so a
gap a skirt fills looks like the ground around it. Depths follow today's rules: `skirtDepth` below the edge
vertex, or, in a chunk a stamp touches, `skirtDepth` below the lowest ground of the coarsest-LOD window; a
bottom vertex shared by two segments takes the lower of the two. `minY`, `maxY` keep their meaning.

The normal is the central difference on the chunk's own lattice, `normalize(h(i-1,j) - h(i+1,j), 2 * step,
h(i,j-1) - h(i,j+1))`, from heights on a lattice with one extra ring outside the chunk. Every value of a
vertex depends on its world position and the LOD only, so two chunks of the same LOD agree byte for byte
along their shared edge.

`buildMesh(job, views)` stays a generator that yields once per lattice row, and `builder.vertexCount(lod)`
stays.

## 4. What a vertex says about the ground (part A, `src/world/groundBlend.js`)

`createGroundBlend(worldGen)` returns `{ createSample(), evaluate(x, z, height, normalX, normalY, normalZ,
lod, sample) }`. Pure, no allocation per call. It is the smooth twin of `worldgen.faceColor`: the same noise
fields, channels, palettes and rules, but soft thresholds instead of one pick per triangle, and nothing that
reads a per-face random.

Notation: `soft(edge, width, value) = smoothstep(edge - width, edge + width, value)`; `p0..p5` is the
biome's palette; `patch = noise(x, z, 1/48, 44)`; `W` = WATER_LEVEL. Every width is multiplied by
`SOFTNESS[lod] = [1, 1.5, 2.4, 3.6]`. `slope = min(1, (1 - normalY) * SLOPE_GAIN[lod])` with
`SLOPE_GAIN = [1, g1, g2, g3]`, measured so that the mean rock weight over mountains matches LOD0
(section 7).

### 4.1 Biome shares

`pick` is `faceColor`'s `blendPick` with faceHash 0.5. Walking the cumulative biome weights `acc`:
`share(b) = soft(accBefore, 0.045, pick) - soft(acc, 0.045, pick)`, the first lower edge counting as 1 and
the last upper edge as 0, so the shares add up to 1. Every biome with a share adds its colour, rock colour,
weights and flowers in proportion.

### 4.2 Per biome

`shore = 1 - smoothstep(W + 1.5, W + 2.9, height)`; `snowLine = 140 + 640 * temperature`.

| Biome | Rock weight | Rock colour | Ground |
| --- | --- | --- | --- |
| snow | `smoothstep(0.32, 0.60, slope)` | `mix(p0, p1, soft(0, 0.15, patch))` | snowy = `smoothstep(snowLine - 70, snowLine + 15, height + 35 patch) * (1 - shore)`; scree = `mix(p1, p2, max(shore, soft(0, 0.2, patch)))`; snow colour = `mix(p4, p3, max(smoothstep(0.24, 0.5, slope), 0.35 * smoothstep(0.35, 0.75, patch)))`; colour = `mix(scree, snow colour, snowy)`; weights: snow = snowy, rest soil |
| pine | `smoothstep(0.36, 0.62, slope)` | p4 | cap = `smoothstep(snowLine - 45, snowLine + 20, height + 30 patch)`; forest = `smoothstep(-0.08, 0.16, forestNoise)`; needles = `max(shore, forest * smoothstep(0.05, 0.3, patch))`; open = `mix(mix(p0, p1, soft(-0.25, 0.12, patch)), p2, soft(0.3, 0.12, patch))`; colour = `mix(mix(mix(open, p0, forest), p3, needles), p5, cap)`; weights: snow = cap, grass = `(1 - cap)(1 - needles)` |
| dunes | `smoothstep(0.28, 0.52, slope)` | p3 | top = `smoothstep(62, 78, height) * (1 - smoothstep(0.14, 0.26, slope))` with colour `mix(p4, p3, red)`, red = `soft(0, 0.15, patch)`; salt = `1 - smoothstep(18, 26, height + 3 patch)`; lee = `smoothstep(0.05, 0.2, -(normalX * DUNE_COS + normalZ * DUNE_SIN))`; sand colour = `mix(mix(p0, p1, soft(0.1, 0.15, patch)), p2, lee)`; colour = `mix(mix(sand colour, p5, salt), top colour, top)`; weights: sand = `(1 - top)(1 - salt)`, snow (crust relief) = `0.6 salt (1 - top)`, grass = `0.5 top (1 - red)`, extra rock = `0.5 top red` |
| archipelago | `smoothstep(0.34, 0.58, slope)` | p5 | green = `smoothstep(W + 1.7, W + 3.3, height + 0.6 patch)`; beach = `smoothstep(W - 0.9, W + 0.3, height)`; reef = `smoothstep(W - 14, W - 10, height)`; colour = p0 to p1 by reef, to p2 by beach, to `mix(p3, p4, soft(0.05, 0.15, patch))` by green; weights: grass = green, sand = 1 - green |
| meadows | `smoothstep(0.34, 0.56, slope)` | p2 | colour = `mix(mix(p0, p1, soft(0.05, 0.2, patch)), p2, shore)`; flowers = `(0.05 + 0.95 * smoothstep(0.18, 0.45, flowerFieldNoise)) * (1 - shore)`; weights: grass = 1 - shore |

The rock weight comes on top: the other weights are multiplied by `1 - rock`. The ground colour never
contains the rock: the shader mixes it in with the detail relief, for crisp edges. The rock colour is
always written, also where the rock weight is 0.

### 4.3 Region overlays

As `applyOverlayColor`, softly: `share = smoothstep(0.35, 0.65, weight + 0.12 patch) * (1 -
smoothstep(0.42, 0.6, slope))`. Ground shades as today with `soft(-0.2, 0.12, patch)` and
`soft(0.3, 0.12, patch)`. The three accents become small drifts: amount `0.5 * smoothstep(0.45, 0.8,
noise(x, z, 1/11, 45))`, the accent chosen softly by `noise(x, z, 1/37, 46)`. A table gives each palette its
surface weights (grass for cherryBlossom, autumnForest, lavenderFields, tulipFields, bambooGrove,
riceTerraces; half grass, half soil for redwoodForest and mangrove; sand for saguaroDesert; snow for frozen;
0.6 snow for saltFlat; 0.35 rock, rest soil for badlands). Flowers fade out by `1 - share`. With stripes, the
vertex colour goes to the mean of the stripe colours (the shader draws the rows).

### 4.4 Stamp paints

As the end of `faceColor`, softly: `share = smoothstep(0.35, 0.65, weight + 0.12 patch)`; `paintShade`'s
thresholds with faceHash 0.5 and a width of 0.12. The ground colour AND the rock colour both go to the paint
by `share`. Surface weights per paint (grass, sand, snow, rock): ash 0 0 0 0; basalt 0 0 0 0.85; wetRock
0 0 0 1; tarmac 0 0 0 0; riverbed 0 0 0 0.25; salt 0 0 0.7 0; sand 0 1 0 0; travertine 0 0 0.35 0.65; mud
0 0 0 0; ice 0 0 1 0; coral 0 0 0 0.6. Flowers fade out by `1 - share`.

### 4.5 Cavity

`0.5 + 0.5 * clamp(6 * (mean of the four neighbours - h) / step, -1, 1)`.

### 4.6 The `overlay` attribute

| Component | Content |
| --- | --- |
| x | slot + weight (weight 0 .. OVERLAY_SWEEP_WEIGHT_MAX): the overlay weight for a tint sweep, `share` for stripes |
| y | tint sweep phase in metres |
| z | ice, 0..1: `smoothstep(0.35, 0.65, weight + 0.12 patch)` of an ice overlay |
| w | stripe coordinate `across / width + 1024`, continuous; 0 in a chunk without stripes |

Vertices are shared now, so neighbours interpolate: per chunk, ONE overlay with a sweep or stripes owns x, y
and w (the one with the largest summed weight, ties to the lower id). Every vertex of that chunk carries its
slot, phase and stripe coordinate, with weight 0 where the overlay does not reach. A chunk without such an
overlay writes zeros.

`record.stripes` gets a `slot`: `(sweepSlot(site.id) + index) % OVERLAY_SWEEP_SLOTS`. A stripes spec may have
2 to 4 colours (validated).

## 5. Terrain system (part A, `src/world/terrain.js`)

- Meshes: indexed geometries with the attributes of section 3. The index attribute is shared by all meshes
  of a LOD. Pools, LOD fades, warm-up meshes, stats and dispose keep working.
- Worker messages carry one `data` buffer instead of four; `bufferPools` holds one stack per LOD. The upload
  budget counts the real bytes.
- The materials use `createGroundShading(ctx)` (section 6) where they used `vertexColor()`,
  `overlayShade`, `normalView` and the ice roughness. Everything else in the materials stays: cloud shadow,
  shore foam, wet sand, seabed, LOD fade, the high-altitude variants.
- `refreshSweepSlots` also fills the stripe slots.
- The old overlay nodes and helpers that nothing uses any more are removed.

## 6. Shading (lead, `src/render/groundShading.js`)

```js
const ground = createGroundShading(ctx);
ground.albedo       // vec3 node, linear: ground, rock, flowers, tint sweep, stripes, ice
ground.normalView   // vec3 node, view space, unit length
ground.roughness    // float node
ground.sweep        // { colorA, colorB, params }: uniform arrays the vegetation sweep reads too
ground.setSweep(slot, tintSweep)     // a resolved overlay's `tintSweep`
ground.clearSweep(slot)              // before the slots are filled again
ground.setStripes(slot, stripes)     // a resolved overlay's `stripes`
ground.isReady()    // false until the detail textures are made; the loading fade waits for it
ground.update()     // once per frame, no allocation
ground.dispose()
```

`params` holds per slot: x = sweep period (s), y = wave length (m), z = 1 while a sweep uses the slot, w = the
number of stripe colours. `isReadyAround` in `terrain.js` answers false while `ground.isReady()` does.

## 7. Checks for part A (`tools/lab/terrain.mjs`, node only)

1. The old golden digests stay, unchanged and passing: `src/dev/legacyChunkMesh.js` holds the old
   `buildMesh` verbatim (with `emitFace` and what it needs), and the `phase1` and `phase3` digests are taken
   from it. That proves heights, face colours and scatter did not move by a bit.
2. New meshes, every LOD, stamped and unstamped chunks: the triangles (through the shared index) have the
   same corners as the old mesher's, bit for bit, in the same order.
3. Two chunks of the same LOD agree byte for byte in every attribute along their shared edge.
4. Worker-cloned options build byte-identical meshes (all attributes), as today.
5. Normals are unit length within 1e-3 and point up; weights add up to at most 255; nothing is NaN.
6. Seams, skirts, coverage and collision as today, for every LOD pair.
7. Colour parity on gentle ground (slope under 0.2), per biome over at least 4 km2: the mean of `mix(ground
   colour, mean flower colour, FLOWER_COVERAGE * flowers)` is within 6 % per channel of the mean `faceColor`
   (with real face hashes). `groundBlend.js` exports `FLOWER_COVERAGE = 0.42`.
8. No confetti: the mean colour step between neighbouring LOD0 vertices is at most a quarter of the mean
   step between neighbouring triangles of the old mesh.
9. LODs agree: over at least 40 mountain chunks the mean rock, snow and grass weights of LOD1 to LOD3 are
   within 0.05 of LOD0. `SLOPE_GAIN` is chosen from this measurement.
10. The overlay checks as today with the new meaning of the attribute; a stripe chunk's coordinate matches
    `stripeAt`.
11. Build time per LOD0 chunk against the old mesher: not slower (printed, limit 1.15 for noise).

`src/dev/terrainChecks.js` and `src/dev/terrainTest.js` (the browser harness) move to the new layout with the
same criteria.

## 8. Detail textures (part B)

`src/render/groundTextureData.js` is pure: no DOM, no three.js, no `Math.random`, no dates. It makes the
same bytes everywhere.

```js
export const GROUND_TEXTURE_SIZE = 512;
export const GROUND_TEXTURE_LAYERS = Object.freeze({ grass: 0, rock: 1, sand: 2, snow: 3, soil: 4, flowers: 5, macro: 6 });
export const GROUND_TEXTURE_INFO  // per layer: { tileMetres, slopeLimit }
export function* buildGroundTextureData(size)  // yields often (at most ~4 ms of work apart); returns Uint8Array(size * size * 4 * 7)
```

RGBA, 8 bits, layer after layer, row by row. Every layer repeats without a seam in both directions.

| Channel | Layers 0 to 4 |
| --- | --- |
| R | brightness variation, 0.5 = unchanged, mean 0.5 +- 0.01 |
| G, B | slope dh/du and dh/dv in metres per metre: `0.5 + 0.5 * clamp(slope / slopeLimit)`, the finite difference of the same height field |
| A | height, 0 to 1 over the layer's own range |

| Layer | Tile | What it shows |
| --- | --- | --- |
| grass | 4 m | thousands of overlapping short blades and clumps, seen from above; darker between them, lighter tips; R deviation 0.10 to 0.14 |
| rock | 8 m | u runs along the wall, v is up: uneven horizontal strata, cracks across and along, chipped faces; must also look right lying flat; R deviation 0.10 to 0.15 |
| sand | 4 m | wind ripples about 0.13 m apart, crests along u, bending, splitting and merging, with fine grain; R deviation 0.04 to 0.07 |
| snow | 8 m | wind-packed crust: long soft drifts and shallow steps along u, fine grain; R deviation 0.03 to 0.05 |
| soil | 4 m | earth with pebbles of 1 to 9 cm, small dents and crumbs; R deviation 0.10 to 0.14 |
| flowers | 4 m | R = flower heads (soft-edged discs with petal outlines, 2 to 6 cm radius, clustered, coverage 0.18 to 0.30, 0 between them); G = one random value per flower, constant over it; B = petal shading; A = height |
| macro | 1024 m | four independent noises, each using the full range with mean 0.5 +- 0.02: R broad patches (3 to 5 per tile, 4 octaves), G finer patches (9 to 13 per tile, 4 octaves), B ridged streaks, A blotches (about 40 per tile) |

`src/render/groundTextures.js`:

```js
const textures = createGroundTextures();
textures.texture   // THREE.DataArrayTexture 512 x 512 x 7, RGBA, NoColorSpace, repeat, mipmaps, anisotropy 8
textures.ready     // Promise, resolves once the data is in the texture (never rejects)
textures.isReady() // boolean
textures.update()  // once per frame: drives the main-thread fallback, at most 4 ms, no work once ready
textures.dispose()
```

The data is made in a short-lived worker (`?worker&inline`, like `terrain.worker.js`); without workers, or if
the worker fails, the same generator runs in slices on the main thread. Until then the texture holds neutral
values (R, G, B, A = 128; the flowers' R = 0). A worker failure is reported once with `console.error`.

`tools/lab/ground-textures.mjs` (node only) checks: size, the same digest twice, seams (the step across the
tile border is no larger than inside the tile), the means and deviations above, slopes against the finite
difference of the height, flower coverage, slope clipping under 1 % of texels, and the build time (under 3 s).
`--out <dir>` writes per layer a lit preview PNG (3 x 3 tiles, light from the upper left at 35 degrees, tinted
with a typical ground colour) and the raw channels, with a small PNG writer on `node:zlib`.

## 9. Working rules

- Match the code around: plain JavaScript modules, two spaces, semicolons, single quotes, English comments
  that explain why. No TODO, no debug output, no new dependencies.
- Handle errors explicitly; no empty catch.
- Node labs only. The lead runs the browser checks.
- Do not commit, push, switch branches or touch files of the other parts.

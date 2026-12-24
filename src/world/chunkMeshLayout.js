// One transferable buffer per chunk. The immutable index is shared by the whole LOD.
export function chunkVertexCount(resolution) {
  const side = resolution + 1;
  return side * side + 4 * side;
}

export function chunkIndexCount(resolution) {
  return resolution * resolution * 6 + resolution * 24;
}

export function chunkMeshBytes(resolution) {
  return chunkVertexCount(resolution) * 48;
}

export function chunkMeshViews(buffer, resolution) {
  const count = chunkVertexCount(resolution);
  return {
    positions: new Float32Array(buffer, 0, 3 * count),
    overlays: new Float32Array(buffer, 12 * count, 4 * count),
    normals: new Int16Array(buffer, 28 * count, 4 * count),
    groundColors: new Uint8Array(buffer, 36 * count, 4 * count),
    groundRocks: new Uint8Array(buffer, 40 * count, 4 * count),
    groundWeights: new Uint8Array(buffer, 44 * count, 4 * count),
  };
}

/** Surface vertex above a skirt bottom. Sides run north, west, south, east. */
export function edgeVertex(resolution, side, along) {
  const stride = resolution + 1;
  if (side === 0) return along;
  if (side === 1) return along * stride;
  if (side === 2) return resolution * stride + along;
  return along * stride + resolution;
}

export function buildChunkIndices(resolution) {
  const indices = new Uint16Array(chunkIndexCount(resolution));
  const stride = resolution + 1;
  let index = 0;
  for (let j = 0; j < resolution; j++) {
    for (let i = 0; i < resolution; i++) {
      const a = j * stride + i;
      indices[index++] = a;
      indices[index++] = a + stride;
      indices[index++] = a + 1;
      indices[index++] = a + 1;
      indices[index++] = a + stride;
      indices[index++] = a + stride + 1;
    }
  }
  for (let side = 0; side < 4; side++) {
    const bottom = stride * (stride + side);
    // Keep the old outward winding and diagonal on each wall.
    const reverse = side === 1 || side === 2;
    for (let i = 0; i < resolution; i++) {
      const start = reverse ? i + 1 : i;
      const end = reverse ? i : i + 1;
      const a = edgeVertex(resolution, side, start);
      const b = edgeVertex(resolution, side, end);
      indices[index++] = a;
      indices[index++] = b;
      indices[index++] = bottom + start;
      indices[index++] = b;
      indices[index++] = bottom + end;
      indices[index++] = bottom + start;
    }
  }
  return indices;
}

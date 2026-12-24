// Frozen pre-upgrade mesher for the terrain lab golden digests and build-time comparison.
export function createLegacyChunkBuilder(worldGen, config) {
  const chunkSize = config.chunkSize;
  const resolutions = config.lodResolutions;
  const skirtDepths = config.skirtDepths;
  const heightScratch = resolutions.map((resolution) => new Float64Array((resolution + 1) * (resolution + 1)));
  const edgeScratch = resolutions.map((resolution) => new Float32Array(resolution * 12));
  const edgeOverlayScratch = resolutions.map((resolution) => new Float32Array(resolution * 16));
  const faceColorOut = new Float32Array(3);
  const faceOverlayOut = new Float32Array(4);
  const SKIRT_SHADE = 0.8;
  // Stamp-aware skirts. A stamp's walls (a canyon, a cliff, a crater rim) can drop further between two
  // coarse lattice points than a fixed skirt hangs, so a chunk that a stamp touches hangs each skirt
  // segment below the lowest ground of its neighbour's edge instead: the neighbour's edge vertices are
  // heightAt samples on the finest (LOD0) lattice inside the COARSEST LOD's segment that holds this
  // one, so their minimum bounds the neighbour's edge at every LOD. Chunks no stamp touches keep the
  // fixed Phase 1 skirts, bit for bit.
  const finestResolution = resolutions[0];
  const coarsestResolution = resolutions[resolutions.length - 1];
  const finestStep = chunkSize / finestResolution;
  const windowStep = chunkSize / coarsestResolution;
  const samplesPerWindow = finestResolution / coarsestResolution;
  const edgeMinima = new Float64Array(4 * coarsestResolution);
  // Per build: whether a stamp touches the chunk, segments per coarsest window, the lowest skirt vertex.
  let stampedBuild = false;
  /** The LOD being built (the skirts read its edge overlays). */
  let currentLod = 0;
  let segmentsPerWindow = 1;
  let skirtFloor = Infinity;

  function vertexCount(lod) {
    const resolution = resolutions[lod];
    return resolution * resolution * 6 + resolution * 24;
  }

  /** The overlay attribute of three (face) or six (skirt quad) vertices from `source` at sourceOffset. */
  function writeOverlay(overlays, vertex, count, source, sourceOffset) {
    for (let corner = 0; corner < count; corner++) {
      const offset = (vertex + corner) * 4;
      overlays[offset] = source[sourceOffset];
      overlays[offset + 1] = source[sourceOffset + 1];
      overlays[offset + 2] = source[sourceOffset + 2];
      overlays[offset + 3] = source[sourceOffset + 3];
    }
  }

  function writeVertex(positions, normals, colors, vertex, x, y, z, normalX, normalY, normalZ, red, green, blue) {
    const offset = vertex * 3;
    positions[offset] = x;
    positions[offset + 1] = y;
    positions[offset + 2] = z;
    normals[offset] = normalX;
    normals[offset + 1] = normalY;
    normals[offset + 2] = normalZ;
    colors[offset] = red;
    colors[offset + 1] = green;
    colors[offset + 2] = blue;
  }

  /** One flat-shaded lattice triangle; its colour stays in faceColorOut for the skirts. */
  function emitFace(output, vertex, ax, ay, az, bx, by, bz, cx, cy, cz, originX, originZ, quadI, quadJ, triangleIndex) {
    const e1x = bx - ax;
    const e1y = by - ay;
    const e1z = bz - az;
    const e2x = cx - ax;
    const e2y = cy - ay;
    const e2z = cz - az;
    let normalX = e1y * e2z - e1z * e2y;
    let normalY = e1z * e2x - e1x * e2z;
    let normalZ = e1x * e2y - e1y * e2x;
    const inverseLength = 1 / Math.sqrt(normalX * normalX + normalY * normalY + normalZ * normalZ);
    normalX *= inverseLength;
    normalY *= inverseLength;
    normalZ *= inverseLength;
    const faceHash = worldGen.hash2(quadI, quadJ, 11 + triangleIndex);
    worldGen.faceColor(
      (ax + bx + cx) / 3 + originX,
      (az + bz + cz) / 3 + originZ,
      (ay + by + cy) / 3,
      1 - normalY,
      normalX,
      normalZ,
      faceHash,
      faceColorOut,
      0,
    );
    const red = faceColorOut[0];
    const green = faceColorOut[1];
    const blue = faceColorOut[2];
    writeVertex(output.positions, output.normals, output.colors, vertex, ax, ay, az, normalX, normalY, normalZ, red, green, blue);
    writeVertex(output.positions, output.normals, output.colors, vertex + 1, bx, by, bz, normalX, normalY, normalZ, red, green, blue);
    writeVertex(output.positions, output.normals, output.colors, vertex + 2, cx, cy, cz, normalX, normalY, normalZ, red, green, blue);
    if (output.overlays) {
      worldGen.faceOverlay((ax + bx + cx) / 3 + originX, (az + bz + cz) / 3 + originZ, faceHash, faceOverlayOut, 0);
      writeOverlay(output.overlays, vertex, 3, faceOverlayOut, 0);
    }
    return vertex + 3;
  }

  function storeEdgeColor(edges, slot, edgeOverlays) {
    edges[slot * 3] = faceColorOut[0] * SKIRT_SHADE;
    edges[slot * 3 + 1] = faceColorOut[1] * SKIRT_SHADE;
    edges[slot * 3 + 2] = faceColorOut[2] * SKIRT_SHADE;
    edgeOverlays[slot * 4] = faceOverlayOut[0];
    edgeOverlays[slot * 4 + 1] = faceOverlayOut[1];
    edgeOverlays[slot * 4 + 2] = faceOverlayOut[2];
    edgeOverlays[slot * 4 + 3] = faceOverlayOut[3];
  }

  /**
   * Lowest heightAt sample of each coarsest-LOD window of the four chunk edges, on the finest lattice
   * (window w of side s at edgeMinima[s * coarsestResolution + w]). Sides: 0 north (z = 0), 1 west
   * (x = 0), 2 south (z = chunkSize), 3 east (x = chunkSize), in the order the skirts are emitted.
   */
  function measureEdgeMinima(originX, originZ) {
    edgeMinima.fill(Infinity);
    for (let side = 0; side < 4; side++) {
      for (let sample = 0; sample <= finestResolution; sample++) {
        const offset = sample * finestStep;
        const x = side === 0 || side === 2 ? originX + offset : side === 1 ? originX : originX + chunkSize;
        const z = side === 1 || side === 3 ? originZ + offset : side === 0 ? originZ : originZ + chunkSize;
        const height = worldGen.heightAt(x, z);
        // A sample on a window boundary belongs to both windows.
        const window = Math.floor(sample / samplesPerWindow);
        const before = sample % samplesPerWindow === 0 ? window - 1 : window;
        for (let index = Math.max(0, before); index <= Math.min(window, coarsestResolution - 1); index++) {
          const slot = side * coarsestResolution + index;
          if (height < edgeMinima[slot]) edgeMinima[slot] = height;
        }
      }
    }
  }

  /**
   * Vertical skirt quad hanging below edge segment a-b (segment `segment` of chunk side `sideIndex`),
   * facing outward: skirtDepth below each end, or on a stamped chunk, one level skirtDepth below the
   * lowest ground of the segment's coarsest-LOD window.
   */
  function emitSkirt(output, vertex, skirtDepth, ax, ay, az, bx, by, bz, outwardX, outwardZ, edges, slot, sideIndex, segment) {
    const red = edges[slot * 3];
    const green = edges[slot * 3 + 1];
    const blue = edges[slot * 3 + 2];
    let lowA = ay - skirtDepth;
    let lowB = by - skirtDepth;
    if (stampedBuild) {
      const ground = edgeMinima[sideIndex * coarsestResolution + Math.floor(segment / segmentsPerWindow)];
      lowA = Math.min(ground, ay, by) - skirtDepth;
      lowB = lowA;
      if (lowA < skirtFloor) skirtFloor = lowA;
    }
    const facesOutward = (bz - az) * outwardX - (bx - ax) * outwardZ > 0;
    const { positions, normals, colors } = output;
    if (facesOutward) {
      writeVertex(positions, normals, colors, vertex, ax, ay, az, outwardX, 0, outwardZ, red, green, blue);
      writeVertex(positions, normals, colors, vertex + 1, bx, by, bz, outwardX, 0, outwardZ, red, green, blue);
      writeVertex(positions, normals, colors, vertex + 2, ax, lowA, az, outwardX, 0, outwardZ, red, green, blue);
      writeVertex(positions, normals, colors, vertex + 3, bx, by, bz, outwardX, 0, outwardZ, red, green, blue);
      writeVertex(positions, normals, colors, vertex + 4, bx, lowB, bz, outwardX, 0, outwardZ, red, green, blue);
      writeVertex(positions, normals, colors, vertex + 5, ax, lowA, az, outwardX, 0, outwardZ, red, green, blue);
    } else {
      writeVertex(positions, normals, colors, vertex, bx, by, bz, outwardX, 0, outwardZ, red, green, blue);
      writeVertex(positions, normals, colors, vertex + 1, ax, ay, az, outwardX, 0, outwardZ, red, green, blue);
      writeVertex(positions, normals, colors, vertex + 2, bx, lowB, bz, outwardX, 0, outwardZ, red, green, blue);
      writeVertex(positions, normals, colors, vertex + 3, ax, ay, az, outwardX, 0, outwardZ, red, green, blue);
      writeVertex(positions, normals, colors, vertex + 4, ax, lowA, az, outwardX, 0, outwardZ, red, green, blue);
      writeVertex(positions, normals, colors, vertex + 5, bx, lowB, bz, outwardX, 0, outwardZ, red, green, blue);
    }
    if (output.overlays) writeOverlay(output.overlays, vertex, 6, edgeOverlayScratch[currentLod], slot * 4);
    return vertex + 6;
  }

  /**
   * Flat-shaded chunk mesh (non-indexed, LOCAL coordinates). Triangulation matches
   * worldGen.groundHeight: quad (i,j) -> [v(i,j), v(i,j+1), v(i+1,j)], [v(i+1,j), v(i,j+1), v(i+1,j+1)].
   * Yields once per lattice row so the main-thread fallback can time-slice it.
   */
  function* buildMesh(job, output) {
    const resolution = resolutions[job.lod];
    const step = chunkSize / resolution;
    const side = resolution + 1;
    const originX = job.cx * chunkSize;
    const originZ = job.cz * chunkSize;
    const heights = heightScratch[job.lod];
    const edges = edgeScratch[job.lod];
    const edgeOverlays = edgeOverlayScratch[job.lod];
    currentLod = job.lod;
    faceOverlayOut.fill(0);
    const skirtDepth = skirtDepths[job.lod];
    let minY = Infinity;
    let maxY = -Infinity;
    for (let j = 0; j <= resolution; j++) {
      for (let i = 0; i <= resolution; i++) {
        const height = worldGen.heightAt(originX + i * step, originZ + j * step);
        heights[j * side + i] = height;
        if (height < minY) minY = height;
        if (height > maxY) maxY = height;
      }
      yield;
    }
    const quadBaseI = job.cx * resolution;
    const quadBaseJ = job.cz * resolution;
    let vertex = 0;
    for (let j = 0; j < resolution; j++) {
      const z0 = j * step;
      const z1 = z0 + step;
      for (let i = 0; i < resolution; i++) {
        const x0 = i * step;
        const x1 = x0 + step;
        const h00 = heights[j * side + i];
        const h10 = heights[j * side + i + 1];
        const h01 = heights[(j + 1) * side + i];
        const h11 = heights[(j + 1) * side + i + 1];
        vertex = emitFace(output, vertex, x0, h00, z0, x0, h01, z1, x1, h10, z0, originX, originZ, quadBaseI + i, quadBaseJ + j, 0);
        if (j === 0) storeEdgeColor(edges, i, edgeOverlays);
        if (i === 0) storeEdgeColor(edges, resolution + j, edgeOverlays);
        vertex = emitFace(output, vertex, x1, h10, z0, x0, h01, z1, x1, h11, z1, originX, originZ, quadBaseI + i, quadBaseJ + j, 1);
        if (j === resolution - 1) storeEdgeColor(edges, 2 * resolution + i, edgeOverlays);
        if (i === resolution - 1) storeEdgeColor(edges, 3 * resolution + j, edgeOverlays);
      }
      yield;
    }
    // Re-read after the yields above: the main-thread fallback interleaves chunk builds.
    stampedBuild = worldGen.hasStamps === true && worldGen.stampsOverlap(originX, originZ, originX + chunkSize, originZ + chunkSize);
    if (stampedBuild) measureEdgeMinima(originX, originZ);
    // Every LOD step divides the coarsest step, so a segment never straddles two windows.
    segmentsPerWindow = resolution / coarsestResolution;
    currentLod = job.lod;
    skirtFloor = Infinity;
    for (let i = 0; i < resolution; i++) {
      vertex = emitSkirt(output, vertex, skirtDepth, i * step, heights[i], 0, (i + 1) * step, heights[i + 1], 0, 0, -1, edges, i, 0, i);
    }
    for (let j = 0; j < resolution; j++) {
      vertex = emitSkirt(
        output, vertex, skirtDepth,
        0, heights[j * side], j * step,
        0, heights[(j + 1) * side], (j + 1) * step,
        -1, 0, edges, resolution + j, 1, j,
      );
    }
    for (let i = 0; i < resolution; i++) {
      const row = resolution * side;
      vertex = emitSkirt(
        output, vertex, skirtDepth,
        i * step, heights[row + i], chunkSize,
        (i + 1) * step, heights[row + i + 1], chunkSize,
        0, 1, edges, 2 * resolution + i, 2, i,
      );
    }
    for (let j = 0; j < resolution; j++) {
      vertex = emitSkirt(
        output, vertex, skirtDepth,
        chunkSize, heights[j * side + resolution], j * step,
        chunkSize, heights[(j + 1) * side + resolution], (j + 1) * step,
        1, 0, edges, 3 * resolution + j, 3, j,
      );
    }
    output.minY = stampedBuild ? skirtFloor : minY - skirtDepth;
    output.maxY = maxY;
    output.vertexCount = vertex;
  }

  return { vertexCount, buildMesh };
}

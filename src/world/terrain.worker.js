// Terrain worker: builds chunk meshes and vegetation scatter off the main thread. Loaded with
// Vite's ?worker&inline import, so it also works inside the single-file build.
import { createWorldGen } from './worldgen.js';
import { createChunkBuilder } from './chunkBuilder.js';
import { chunkMeshBytes, chunkMeshViews } from './chunkMeshLayout.js';

let builder = null;
let lodResolutions = null;
function drain(steps) {
  let progress = steps.next();
  while (!progress.done) progress = steps.next();
}
function ensureBuffer(candidate, bytes) {
  return candidate instanceof ArrayBuffer && candidate.byteLength === bytes ? candidate : new ArrayBuffer(bytes);
}
self.onmessage = (event) => {
  const message = event.data;
  try {
    if (message.type === 'init') {
      builder = createChunkBuilder(createWorldGen(message.seed, message.options), message.config);
      lodResolutions = message.config.lodResolutions;
      self.postMessage({ type: 'ready' });
    } else if (message.type === 'mesh') {
      const started = performance.now();
      const resolution = lodResolutions[message.lod];
      message.data = ensureBuffer(message.data, chunkMeshBytes(resolution));
      const output = chunkMeshViews(message.data, resolution);
      drain(builder.buildMesh(message, output));
      message.minY = output.minY;
      message.maxY = output.maxY;
      message.buildMs = performance.now() - started;
      self.postMessage(message, [message.data]);
    } else if (message.type === 'scatter') {
      const started = performance.now();
      message.data = ensureBuffer(message.data, message.floats * Float32Array.BYTES_PER_ELEMENT);
      drain(builder.buildScatter(message, new Float32Array(message.data)));
      message.buildMs = performance.now() - started;
      self.postMessage(message, [message.data]);
    }
  } catch (error) {
    self.postMessage({
      type: 'error',
      message: String(error && error.message ? error.message : error),
      stack: String(error && error.stack ? error.stack : ''),
    });
  }
};

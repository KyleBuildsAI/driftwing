import GroundTexturesWorker from './groundTextures.worker.js?worker&inline';
import * as THREE from 'three/webgpu';
import { buildGroundTextureData, GROUND_TEXTURE_LAYERS, GROUND_TEXTURE_SIZE } from './groundTextureData.js';

const SIZE = GROUND_TEXTURE_SIZE;
const DEPTH = Object.keys(GROUND_TEXTURE_LAYERS).length;
const LAYER_BYTES = SIZE * SIZE * 4;

// Keep the texture and its dimensions stable while the terrain shaders warm up.
function neutralTexture() {
  const data = new Uint8Array(LAYER_BYTES * DEPTH).fill(128);
  const start = LAYER_BYTES * GROUND_TEXTURE_LAYERS.flowers;
  for (let i = start; i < start + LAYER_BYTES; i += 4) data[i] = 0;
  const texture = new THREE.DataArrayTexture(data, SIZE, SIZE, DEPTH);
  texture.format = THREE.RGBAFormat;
  texture.type = THREE.UnsignedByteType;
  texture.colorSpace = THREE.NoColorSpace;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = 8;
  texture.needsUpdate = true;
  return texture;
}

export function createGroundTextures() {
  const texture = neutralTexture();
  let resolveReady;
  const ready = new Promise((resolve) => { resolveReady = resolve; });
  let worker = null;
  let steps = null;
  let complete = false;
  let disposed = false;

  function stopWorker() {
    if (!worker) return;
    worker.onmessage = worker.onerror = worker.onmessageerror = null;
    worker.terminate();
    worker = null;
  }

  function finish(data) {
    stopWorker();
    steps = null;
    texture.image.data = data;
    texture.needsUpdate = true;
    complete = true;
    resolveReady();
  }

  function fallback(detail) {
    if (disposed || complete || steps) return;
    stopWorker();
    console.error('[DRIFTWING] ground texture worker failed; continuing with main-thread generation', detail);
    steps = buildGroundTextureData(SIZE);
  }

  try {
    if (typeof Worker !== 'function') throw new Error('this browser has no Worker support');
    worker = new GroundTexturesWorker({ name: 'driftwing-ground-textures' });
    worker.onmessage = ({ data: message }) => {
      if (!worker) return;
      if (message?.type === 'error') {
        fallback(`${message.message}\n${message.stack}`);
      } else if (message?.type === 'ready' && message.data instanceof ArrayBuffer && message.data.byteLength === LAYER_BYTES * DEPTH) {
        finish(new Uint8Array(message.data));
      } else {
        fallback('invalid ground texture worker response');
      }
    };
    worker.onerror = (event) => {
      event.preventDefault();
      fallback(event.message || 'ground texture worker error event');
    };
    worker.onmessageerror = () => fallback('ground texture worker message could not be deserialised');
    worker.postMessage({ size: SIZE });
  } catch (error) {
    fallback(error);
  }

  function update() {
    if (!steps) return;
    // Leave room in the 4 ms budget for the last step before the next yield.
    const deadline = performance.now() + 3;
    do {
      const result = steps.next();
      if (result.done) return finish(result.value);
    } while (performance.now() < deadline);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    stopWorker();
    steps = null;
    texture.dispose();
    // Release any startup waiters even when generation was cancelled.
    resolveReady();
  }

  return { texture, ready, isReady: () => complete && !disposed, update, dispose };
}

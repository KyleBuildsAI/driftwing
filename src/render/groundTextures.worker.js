// One job per worker. The main thread runs this same generator in slices if workers fail.
import { buildGroundTextureData } from './groundTextureData.js';

self.onmessage = (event) => {
  try {
    const steps = buildGroundTextureData(event.data.size);
    let result = steps.next();
    while (!result.done) result = steps.next();
    const data = result.value.buffer;
    self.postMessage({ type: 'ready', data }, [data]);
  } catch (error) {
    self.postMessage({
      type: 'error',
      message: String(error?.message ?? error),
      stack: String(error?.stack ?? ''),
    });
  } finally {
    self.close();
  }
};

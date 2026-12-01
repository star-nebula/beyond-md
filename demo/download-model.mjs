/* global Response */
// Pre-download the embedding model into the Hugging Face cache during the
// image build. The runtime CLI then loads it offline from the cache.
// @huggingface/transformers does not read HF_ENDPOINT itself, so when a
// mirror is configured via HF_ENDPOINT we point env.remoteHost at it;
// unset keeps the default (https://huggingface.co/).
import { env, pipeline } from '@huggingface/transformers';
import os from 'node:os';
import path from 'node:path';

const endpoint = (process.env.HF_ENDPOINT || '').trim();
if (endpoint) {
  env.remoteHost = endpoint.endsWith('/') ? endpoint : `${endpoint}/`;
  console.log(`[download-model] using HF_ENDPOINT=${env.remoteHost}`);
} else {
  console.log(`[download-model] using default remote ${env.remoteHost}`);
}

// Docker builds on restricted networks often reset long downloads mid-body
// (undici UND_ERR_SOCKET). Buffer each file and retry the whole request a few
// times so a flaky connection does not fail the image build.
const attempts = 5;
const originalFetch = env.fetch;
env.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input.url;
  let lastError;
  for (let i = 1; i <= attempts; i++) {
    try {
      const response = await originalFetch(input, {
        ...init,
        signal: AbortSignal.timeout(600_000),
      });
      if (!response.ok) return response;
      const body = await response.arrayBuffer();
      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } catch (error) {
      lastError = error;
      if (i === attempts) break;
      console.error(`[download-model] retry ${i}/${attempts} for ${url}: ${error.message}`);
      await new Promise((resolve) => setTimeout(resolve, 2_000 * i));
    }
  }
  throw lastError;
};

// Persist the download into the same cache the runtime reads (~/.cache/huggingface).
// Without this, @huggingface/transformers defaults to its package-local .cache dir,
// so a build-time seed copied into /root/.cache/huggingface would be ignored.
const cacheDir = path.join(os.homedir(), '.cache', 'huggingface');
env.cacheDir = cacheDir;
console.log(`[download-model] cacheDir=${cacheDir}`);

const model = 'Xenova/multilingual-e5-small';
await pipeline('feature-extraction', model, { device: 'cpu', dtype: 'q8' });
console.log(`[download-model] ${model} ready`);

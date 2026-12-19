import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { sandboxDir } from './helpers/sandbox.js';

// Set vault path before any imports that read config
const rerankerVault = sandboxDir('reranker-');
process.env.OBSIDIAN_VAULT_PATH = rerankerVault;
delete process.env.RERANKER_MODEL;
afterAll(() =>
  rmSync(rerankerVault, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
);

vi.mock('@huggingface/transformers', () => ({
  env: { cacheDir: '', logLevel: 30 },
  LogLevel: { ERROR: 40 },
  AutoTokenizer: {
    from_pretrained: vi.fn().mockResolvedValue(
      // Mock tokenizer function
      vi.fn().mockReturnValue({ __encoded: true }),
    ),
  },
  AutoModelForSequenceClassification: {
    from_pretrained: vi.fn().mockResolvedValue(
      // Mock model function — will be overridden in tests for different logits shapes
      vi.fn().mockResolvedValue({
        logits: { data: new Float32Array([0.5, 0.8]), dims: [2, 1] },
      }),
    ),
  },
  AutoModel: { from_pretrained: vi.fn() },
  PreTrainedModel: { from_pretrained: vi.fn() },
}));

// Device selection is tested against real persistent state in reranker-device.test.ts.
vi.mock('../src/inference/reranker-device.js', () => ({
  RerankerDevice: class {
    scoreAll(_query: string, _candidates: unknown[], cpu: () => Promise<number[]>) {
      return cpu();
    }
  },
}));

type ScoreFn = (
  inputs: Array<{ text: string; text_pair: string }>,
) => Promise<Array<Array<{ label: string; score: number }>>>;

interface MockedSequenceClassification {
  from_pretrained: ReturnType<
    typeof vi.fn<
      (name: string, options?: { progress_callback?: (value: unknown) => void }) => Promise<unknown>
    >
  >;
}

async function getMockedTokenizer(): Promise<MockedSequenceClassification> {
  const transformers = (await import('@huggingface/transformers')) as unknown as {
    AutoTokenizer: MockedSequenceClassification;
  };
  return transformers.AutoTokenizer;
}

async function getMockedSequenceClassification(): Promise<MockedSequenceClassification> {
  const transformers = (await import('@huggingface/transformers')) as unknown as {
    AutoModelForSequenceClassification: MockedSequenceClassification;
  };
  return transformers.AutoModelForSequenceClassification;
}

async function getMockedAutoModel(): Promise<MockedSequenceClassification> {
  const transformers = (await import('@huggingface/transformers')) as unknown as {
    PreTrainedModel: MockedSequenceClassification;
  };
  return transformers.PreTrainedModel;
}

const { CrossEncoderReranker, reranker } = await import('../src/inference/reranker.js');

// ─── Mock pipeline factory ────────────────────────────────────────────────────
// Simulates @huggingface/transformers text-classification output:
// batch input → Array<Array<{label, score}>> (one array of labels per candidate)
function makeMockPipeline(
  scoreFn: (inputIndex: number) => number,
): (inputs: unknown[], opts?: unknown) => Promise<Array<Array<{ label: string; score: number }>>> {
  // eslint-disable-next-line @typescript-eslint/require-await
  return async (inputs) =>
    inputs.map((_, i) => [
      { label: 'LABEL_0', score: 1 - scoreFn(i) },
      { label: 'LABEL_1', score: scoreFn(i) },
    ]);
}

function makeReranker(scoreFn: (i: number) => number): InstanceType<typeof CrossEncoderReranker> {
  const r = new CrossEncoderReranker('mock-model');
  // Inject mock pipeline, bypassing ensureLoaded()
  (r as unknown as Record<string, unknown>)['pipeline'] = makeMockPipeline(scoreFn);
  return r;
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('CrossEncoderReranker.scoreAll', () => {
  it('returns one score per candidate in input order', async () => {
    const r = makeReranker((i) => 1 - i * 0.1);
    const candidates = [
      { title: 'A', chunkText: 'text a', snippet: '' },
      { title: 'B', chunkText: 'text b', snippet: '' },
      { title: 'C', chunkText: 'text c', snippet: '' },
    ];
    const scores = await r.scoreAll('query', candidates);
    assert.strictEqual(scores.length, 3);
    assert.ok(Math.abs((scores[0] ?? 0) - 1.0) < 0.001);
    assert.ok(Math.abs((scores[1] ?? 0) - 0.9) < 0.001);
    assert.ok(Math.abs((scores[2] ?? 0) - 0.8) < 0.001);
  });

  it('uses chunkText when available, falls back to snippet', async () => {
    const seenTexts: string[] = [];
    const r = new CrossEncoderReranker('mock-model');
    (r as unknown as Record<string, unknown>)['pipeline'] =
      // eslint-disable-next-line @typescript-eslint/require-await
      async (inputs: Array<{ text: string; text_pair: string }>) => {
        seenTexts.push(...inputs.map((x) => x.text_pair));
        return inputs.map(() => [
          { label: 'LABEL_0', score: 0.1 },
          { label: 'LABEL_1', score: 0.9 },
        ]);
      };
    await r.scoreAll('q', [
      { title: 'T1', chunkText: 'chunk text', snippet: 'snippet text' },
      { title: 'T2', chunkText: undefined, snippet: 'fallback snippet' },
    ]);
    assert.ok(seenTexts[0]?.includes('chunk text'), 'chunkText should be used when present');
    assert.ok(
      seenTexts[1]?.includes('fallback snippet'),
      'snippet should be used when chunkText absent',
    );
  });

  it('text_pair includes title and content separated by newlines', async () => {
    const seenPairs: string[] = [];
    const r = new CrossEncoderReranker('mock-model');
    (r as unknown as Record<string, unknown>)['pipeline'] =
      // eslint-disable-next-line @typescript-eslint/require-await
      async (inputs: Array<{ text: string; text_pair: string }>) => {
        seenPairs.push(...inputs.map((x) => x.text_pair));
        return inputs.map(() => [
          { label: 'LABEL_0', score: 0.1 },
          { label: 'LABEL_1', score: 0.9 },
        ]);
      };
    await r.scoreAll('q', [{ title: 'My Title', chunkText: 'chunk body', snippet: '' }]);
    assert.ok(seenPairs[0]?.startsWith('My Title\n\n'), 'text_pair should start with title');
    assert.ok(seenPairs[0]?.includes('chunk body'), 'text_pair should include content');
  });

  it('returns zeros when pipeline throws (graceful fallback)', async () => {
    const r = new CrossEncoderReranker('mock-model');
    // eslint-disable-next-line @typescript-eslint/require-await
    (r as unknown as Record<string, unknown>)['pipeline'] = async () => {
      throw new Error('pipeline exploded');
    };
    const candidates = [
      { title: 'A', chunkText: 'x', snippet: '' },
      { title: 'B', chunkText: 'y', snippet: '' },
    ];
    const scores = await r.scoreAll('q', candidates);
    assert.strictEqual(scores.length, 2);
    assert.strictEqual(scores[0], 0);
    assert.strictEqual(scores[1], 0);
  });

  it('handles empty candidates array', async () => {
    const r = makeReranker(() => 0.5);
    const scores = await r.scoreAll('q', []);
    assert.deepEqual(scores, []);
  });

  it('processes candidates in batches of 4', async () => {
    const callCount = { value: 0 };
    const r = new CrossEncoderReranker('mock-model');
    (r as unknown as Record<string, unknown>)['pipeline'] =
      // eslint-disable-next-line @typescript-eslint/require-await
      async (inputs: unknown[]) => {
        callCount.value++;
        return inputs.map(() => [
          { label: 'LABEL_0', score: 0.1 },
          { label: 'LABEL_1', score: 0.9 },
        ]);
      };
    const candidates = Array.from({ length: 9 }, (_, i) => ({
      title: `C${i}`,
      chunkText: `text ${i}`,
      snippet: '',
    }));
    const scores = await r.scoreAll('q', candidates);
    assert.strictEqual(scores.length, 9);
    assert.strictEqual(
      callCount.value,
      3,
      'should make 3 calls for 9 candidates with batch size 4',
    );
    for (const s of scores) {
      assert.ok(Math.abs(s - 0.9) < 0.001);
    }
  });

  it('falls back to 0 when LABEL_1 is missing from output', async () => {
    const r = new CrossEncoderReranker('mock-model');
    (r as unknown as Record<string, unknown>)['pipeline'] =
      // eslint-disable-next-line @typescript-eslint/require-await
      async (_inputs: unknown[]) => {
        return [[{ label: 'LABEL_0', score: 0.2 }], [{ label: 'LABEL_1', score: 0.8 }]];
      };
    const candidates = [
      { title: 'A', chunkText: 'x', snippet: '' },
      { title: 'B', chunkText: 'y', snippet: '' },
    ];
    const scores = await r.scoreAll('q', candidates);
    assert.strictEqual(scores[0], 0, 'should fallback to 0 when LABEL_1 is absent');
    assert.ok(Math.abs((scores[1] ?? 0) - 0.8) < 0.001);
  });
});

describe('CrossEncoderReranker.ensureLoaded deduplication', () => {
  it('concurrent calls to ensureLoaded load the model only once', async () => {
    let loadCount = 0;
    const r = new CrossEncoderReranker('mock-model');

    // Override: simulate slow load
    (r as unknown as Record<string, unknown>)['_loadModel'] = async () => {
      loadCount++;
      await new Promise((res) => setTimeout(res, 10));
      return makeMockPipeline(() => 0.5);
    };

    // Trigger two concurrent loads
    const [s1, s2] = await Promise.all([
      r.scoreAll('q', [{ title: 'X', chunkText: 'x', snippet: '' }]),
      r.scoreAll('q', [{ title: 'Y', chunkText: 'y', snippet: '' }]),
    ]);
    assert.ok(Array.isArray(s1));
    assert.ok(Array.isArray(s2));
    assert.strictEqual(loadCount, 1, 'model should be loaded exactly once');
  });
});

describe('CrossEncoderReranker._loadModel', () => {
  afterEach(() => vi.restoreAllMocks());

  it('forwards each query and document pair with padding, truncation, and the default 128-token cap', async () => {
    const AutoTokenizer = await getMockedTokenizer();
    const AutoModelForSequenceClassification = await getMockedSequenceClassification();
    const tokenizerFn = vi.fn().mockReturnValue({ __encoded: true });
    AutoTokenizer.from_pretrained.mockResolvedValue(tokenizerFn);
    AutoModelForSequenceClassification.from_pretrained.mockClear();

    const r = new CrossEncoderReranker('onnx-community/bge-reranker-v2-m3-ONNX');
    const scoreFn = await (r as unknown as { _loadModel: () => Promise<unknown> })._loadModel();
    await (scoreFn as ScoreFn)([
      { text: 'first query', text_pair: 'first document' },
      { text: 'second query', text_pair: 'second document' },
    ]);

    assert.deepStrictEqual(tokenizerFn.mock.calls, [
      [
        ['first query'],
        {
          text_pair: ['first document'],
          padding: true,
          truncation: true,
          max_length: 128,
        },
      ],
      [
        ['second query'],
        {
          text_pair: ['second document'],
          padding: true,
          truncation: true,
          max_length: 128,
        },
      ],
    ]);
    expect(AutoModelForSequenceClassification.from_pretrained).toHaveBeenCalledWith(
      'onnx-community/bge-reranker-v2-m3-ONNX',
      expect.objectContaining({ dtype: 'int8', device: 'cpu' }),
    );
  });

  it.each([256, 512])('passes an explicit %i-token cap to the tokenizer', async (maxLength) => {
    const AutoTokenizer = await getMockedTokenizer();
    const tokenizerFn = vi.fn().mockReturnValue({ __encoded: true });
    AutoTokenizer.from_pretrained.mockResolvedValue(tokenizerFn);

    const r = new CrossEncoderReranker('test-model', maxLength);
    const scoreFn = await (r as unknown as { _loadModel: () => Promise<unknown> })._loadModel();
    await (scoreFn as ScoreFn)([{ text: 'query', text_pair: 'document' }]);

    assert.deepStrictEqual(tokenizerFn.mock.calls, [
      [
        ['query'],
        { text_pair: ['document'], padding: true, truncation: true, max_length: maxLength },
      ],
    ]);
  });

  it('returns a scoring function that extracts single-label logits', async () => {
    const AutoModelForSequenceClassification = await getMockedSequenceClassification();
    const modelFn = vi
      .fn()
      .mockResolvedValueOnce({ logits: { data: new Float32Array([0.1]), dims: [1, 1] } })
      .mockResolvedValueOnce({ logits: { data: new Float32Array([0.9]), dims: [1, 1] } });
    AutoModelForSequenceClassification.from_pretrained.mockResolvedValue(modelFn);

    const r = new CrossEncoderReranker('test-model');
    const scoreFn = await (r as unknown as { _loadModel: () => Promise<unknown> })._loadModel();

    const result = await (scoreFn as ScoreFn)([
      { text: 'q1', text_pair: 'doc1' },
      { text: 'q2', text_pair: 'doc2' },
    ]);

    assert.strictEqual(result.length, 2);
    assert.strictEqual(result[0]![0]!.label, 'LABEL_1');
    assert.ok(Math.abs(result[0]![0]!.score - 0.1) < 0.001);
    assert.ok(Math.abs(result[1]![0]!.score - 0.9) < 0.001);
  });

  it('returns a scoring function that extracts last-label logits for multi-label models', async () => {
    const AutoModelForSequenceClassification = await getMockedSequenceClassification();
    const modelFn = vi
      .fn()
      .mockResolvedValueOnce({ logits: { data: new Float32Array([0.1, 0.2]), dims: [1, 2] } })
      .mockResolvedValueOnce({ logits: { data: new Float32Array([0.3, 0.4]), dims: [1, 2] } });
    AutoModelForSequenceClassification.from_pretrained.mockResolvedValue(modelFn);

    const r = new CrossEncoderReranker('test-model');
    const scoreFn = await (r as unknown as { _loadModel: () => Promise<unknown> })._loadModel();

    const result = await (scoreFn as ScoreFn)([
      { text: 'q1', text_pair: 'doc1' },
      { text: 'q2', text_pair: 'doc2' },
    ]);

    assert.strictEqual(result.length, 2);
    // First pair: label 1 (index 1) = 0.2
    assert.ok(Math.abs(result[0]![0]!.score - 0.2) < 0.001);
    // Second pair: label 1 (index 1) = 0.4
    assert.ok(Math.abs(result[1]![0]!.score - 0.4) < 0.001);
  });

  it('falls back to 0 when logit data is missing', async () => {
    const AutoModelForSequenceClassification = await getMockedSequenceClassification();
    const modelFn = vi.fn().mockResolvedValue({
      logits: { data: new Float32Array([]), dims: [1, 1] },
    });
    AutoModelForSequenceClassification.from_pretrained.mockResolvedValue(modelFn);

    const r = new CrossEncoderReranker('test-model');
    const scoreFn = await (r as unknown as { _loadModel: () => Promise<unknown> })._loadModel();

    const result = await (scoreFn as ScoreFn)([{ text: 'q1', text_pair: 'doc1' }]);

    assert.strictEqual(result[0]![0]!.score, 0);
  });

  it('scores candidates independently so padding or batch neighbors cannot drift scores', async () => {
    const AutoTokenizer = await getMockedTokenizer();
    const AutoModel = await getMockedAutoModel();
    const tokenizerFn = vi
      .fn()
      .mockImplementation((queries: string[], options: { text_pair: string[] }) => {
        const lengths = options.text_pair.map((pair) => pair.length);
        const width = Math.max(...lengths);
        const data = lengths.flatMap((length) => [
          length,
          ...Array<number>(width - length).fill(0),
        ]);
        return { input_ids: { data, dims: [queries.length, width] } };
      });
    AutoTokenizer.from_pretrained.mockResolvedValue(tokenizerFn);
    AutoModel.from_pretrained.mockResolvedValue(
      vi.fn().mockImplementation((encoded: { input_ids: { data: number[]; dims: number[] } }) => {
        const batch = encoded.input_ids.dims[0] ?? 0;
        const width = encoded.input_ids.dims[1] ?? 0;
        // Models with tensor-wide dynamic quantization couple rows through the
        // padded width and the other rows in the batch.
        const data = new Float32Array(batch);
        for (let row = 0; row < batch; row++) {
          const ownTokens = encoded.input_ids.data[row * width] ?? 0;
          data[row] = ownTokens + width * 0.5 + batch * 0.25;
        }
        return { logits: { data, dims: [batch, 1] } };
      }),
    );

    const r = new CrossEncoderReranker('onnx-community/gte-multilingual-reranker-base');
    const query = 'q';
    const candidates = [
      { title: 'A', chunkText: 'short', snippet: '' },
      { title: 'B', chunkText: 'a much longer body of text', snippet: '' },
      { title: 'C', chunkText: 'medium body', snippet: '' },
    ];

    const batched = await r.scoreAll(query, candidates);
    for (const [index, candidate] of candidates.entries()) {
      const solo = await r.scoreAll(query, [candidate]);
      assert.ok(
        Math.abs(batched[index]! - solo[0]!) < 1e-9,
        `candidate ${index} drifted: batch=${batched[index]} solo=${solo[0]}`,
      );
    }
  });
});

describe('GTE default reranker', () => {
  it('keeps tokenizer fetching in the download phase after native model loading', async () => {
    const { loadRerankerModel } = await import('../src/inference/reranker-model.js');
    const phases: unknown[] = [];
    const model = await getMockedAutoModel();
    model.from_pretrained.mockImplementation((_name, options) => {
      assert.ok(options?.progress_callback);
      options.progress_callback({ status: 'done', file: 'onnx/model_fp16.onnx' });
      return Promise.resolve(vi.fn());
    });
    const tokenizer = await getMockedTokenizer();
    tokenizer.from_pretrained.mockImplementation((_name, options) => {
      assert.equal(phases.at(-1), 'download');
      assert.ok(options?.progress_callback);
      options.progress_callback({ status: 'done', file: 'tokenizer_config.json' });
      assert.equal(
        phases.at(-1),
        'download',
        'one completed file must not shorten another file download',
      );
      return Promise.resolve(vi.fn());
    });
    await loadRerankerModel(
      'onnx-community/gte-multilingual-reranker-base',
      256,
      'webgpu',
      (phase) => phases.push(phase),
    );
    assert.ok(phases.includes('loading'));
  });

  it('scores paired inputs with raw GTE logits through the CPU int8 generic model', async () => {
    const AutoTokenizer = await getMockedTokenizer();
    const AutoModel = await getMockedAutoModel();
    AutoModel.from_pretrained.mockClear();
    const tokenizerFn = vi.fn().mockReturnValue({ __encoded: true });
    AutoTokenizer.from_pretrained.mockResolvedValue(tokenizerFn);
    AutoModel.from_pretrained.mockResolvedValue(
      vi
        .fn()
        .mockResolvedValueOnce({ logits: { data: new Float32Array([2]), dims: [1, 1] } })
        .mockResolvedValueOnce({ logits: { data: new Float32Array([-3]), dims: [1, 1] } }),
    );

    const scores = await reranker.scoreAll('internal links', [
      { title: 'Links', snippet: 'Use internal links to connect notes' },
      { title: 'Bread', snippet: 'Bread is baked in an oven' },
    ]);

    assert.deepStrictEqual(scores, [2, -3]);
    expect(AutoModel.from_pretrained).toHaveBeenCalledWith(
      'onnx-community/gte-multilingual-reranker-base',
      expect.objectContaining({ dtype: 'int8', device: 'cpu' }),
    );
    assert.deepStrictEqual(tokenizerFn.mock.calls, [
      [
        ['internal links'],
        {
          text_pair: ['Links\n\nUse internal links to connect notes'],
          padding: true,
          truncation: true,
          max_length: 256,
        },
      ],
      [
        ['internal links'],
        {
          text_pair: ['Bread\n\nBread is baked in an oven'],
          padding: true,
          truncation: true,
          max_length: 256,
        },
      ],
    ]);
  });

  it.each([
    { name: 'missing logits', logits: undefined },
    { name: 'wrong label count', logits: { data: new Float32Array([2, 3]), dims: [1, 2] } },
    { name: 'wrong batch count', logits: { data: new Float32Array([2, 3]), dims: [2, 1] } },
    { name: 'short data', logits: { data: new Float32Array([]), dims: [1, 1] } },
    { name: 'nonfinite data', logits: { data: new Float32Array([Number.NaN]), dims: [1, 1] } },
  ])('falls back when GTE returns $name', async ({ logits }) => {
    const AutoModel = await getMockedAutoModel();
    AutoModel.from_pretrained.mockResolvedValue(vi.fn().mockResolvedValue({ logits }));
    const r = new CrossEncoderReranker('onnx-community/gte-multilingual-reranker-base');
    const scores = await r.scoreAll('query', [
      { title: 'A', snippet: 'first' },
      { title: 'B', snippet: 'second' },
    ]);
    assert.deepStrictEqual(scores, [0, 0]);
  });
});

describe('CrossEncoderReranker.ensureLoaded failure', () => {
  it('warns on stderr and reports the failure instead of hiding it', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const r = new CrossEncoderReranker('mock-model');
      (r as unknown as Record<string, unknown>)['_loadModel'] = () => {
        throw new Error('model failed');
      };
      assert.deepEqual(await r.scoreAll('q', [{ title: 'A', snippet: 'a' }]), [0]);
      assert.equal(r.status.applied, false);
      assert.equal(r.status.attempted, true);
      assert.match(r.status.error ?? '', /model failed/);
      assert.ok(
        stderr.mock.calls.some((c) =>
          c[0]?.toString().includes('[rerank] WARNING: rerank did not run'),
        ),
        'the failure must produce a visible warning',
      );
    } finally {
      stderr.mockRestore();
    }
  });

  it('returns zeros when model load fails', async () => {
    const r = new CrossEncoderReranker('mock-model');
    (r as unknown as Record<string, unknown>)['_loadModel'] = () => {
      throw new Error('model load failed');
    };

    const candidates = [
      { title: 'A', chunkText: 'x', snippet: '' },
      { title: 'B', chunkText: 'y', snippet: '' },
    ];
    const scores = await r.scoreAll('q', candidates);
    assert.strictEqual(scores.length, 2);
    assert.strictEqual(scores[0], 0);
    assert.strictEqual(scores[1], 0);
  });

  it('judges a load failure once per process and warns once with the original cause', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const r = new CrossEncoderReranker('mock-model');
      let loadAttempts = 0;
      const failure = new Error('model unavailable', { cause: new Error('Connect Timeout Error') });
      (r as unknown as Record<string, unknown>)['_loadModel'] = () => {
        loadAttempts++;
        return Promise.reject(failure);
      };

      const first = await r.scoreAllWithStatus('q', [{ title: 'A', snippet: 'a' }]);
      const second = await r.scoreAllWithStatus('q', [{ title: 'A', snippet: 'a' }]);
      const third = await r.scoreAllWithStatus('q', [{ title: 'A', snippet: 'a' }]);

      assert.strictEqual(loadAttempts, 1, 'later queries must replay the load failure');
      for (const outcome of [first, second, third]) {
        assert.deepStrictEqual(outcome.scores, [0]);
        assert.equal(outcome.attempted, true);
        assert.equal(outcome.applied, false);
        assert.equal(
          outcome.error,
          'Error: model unavailable (cause: Connect Timeout Error)',
          'the cached failure keeps the original cause',
        );
      }
      assert.equal(r.status.attempted, true);
      assert.equal(r.status.applied, false);
      assert.equal(r.status.error, 'Error: model unavailable (cause: Connect Timeout Error)');

      const warnings = stderr.mock.calls.filter((call) =>
        call[0]?.toString().includes('[rerank] WARNING: rerank did not run'),
      );
      assert.strictEqual(warnings.length, 1, 'the failure is reported once, not per query');
      const warning = warnings[0]?.[0]?.toString() ?? '';
      assert.match(warning, /Cause: Error: model unavailable \(cause: Connect Timeout Error\)/);
    } finally {
      stderr.mockRestore();
    }
  });

  it('keeps the same-process verdict after recovery but retries on a new instance', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      let modelAvailable = false;
      let loadAttempts = 0;
      const loadModel = () => {
        loadAttempts++;
        if (!modelAvailable) return Promise.reject(new Error('model unavailable'));
        return Promise.resolve(makeMockPipeline(() => 0.7));
      };

      const r = new CrossEncoderReranker('mock-model');
      (r as unknown as Record<string, unknown>)['_loadModel'] = loadModel;
      const first = await r.scoreAllWithStatus('q', [{ title: 'A', snippet: 'a' }]);
      assert.equal(first.applied, false);

      // The network recovers or the model is installed while the process runs.
      modelAvailable = true;
      const second = await r.scoreAllWithStatus('q', [{ title: 'A', snippet: 'a' }]);
      assert.equal(second.applied, false, 'the same process keeps its failed verdict');
      assert.strictEqual(loadAttempts, 1, 'no retry happens within the same process');

      const restarted = new CrossEncoderReranker('mock-model');
      (restarted as unknown as Record<string, unknown>)['_loadModel'] = loadModel;
      const third = await restarted.scoreAllWithStatus('q', [{ title: 'A', snippet: 'a' }]);
      assert.equal(third.applied, true, 'a new instance (next process) retries the load');
      assert.strictEqual(loadAttempts, 2);
      assert.ok(Math.abs(third.scores[0]! - 0.7) < 0.001);
    } finally {
      stderr.mockRestore();
    }
  });

  it('shares one load and one warning across concurrent failing calls', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const r = new CrossEncoderReranker('mock-model');
      let loadAttempts = 0;
      (r as unknown as Record<string, unknown>)['_loadModel'] = () => {
        loadAttempts++;
        return new Promise((_resolve, reject) =>
          setTimeout(() => reject(new Error('model unavailable')), 10),
        );
      };

      const outcomes = await Promise.all([
        r.scoreAllWithStatus('a', [{ title: 'A', snippet: 'a' }]),
        r.scoreAllWithStatus('b', [{ title: 'B', snippet: 'b' }]),
      ]);
      assert.strictEqual(loadAttempts, 1);
      assert.ok(outcomes.every((outcome) => !outcome.applied && outcome.attempted));
      const warnings = stderr.mock.calls.filter((call) =>
        call[0]?.toString().includes('[rerank] WARNING: rerank did not run'),
      );
      assert.strictEqual(warnings.length, 1);
    } finally {
      stderr.mockRestore();
    }
  });

  it('keeps warning on every inference failure after the model loaded', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const r = new CrossEncoderReranker('mock-model');
      (r as unknown as Record<string, unknown>)['pipeline'] =
        // eslint-disable-next-line @typescript-eslint/require-await
        async () => {
          throw new Error('inference failed');
        };

      await r.scoreAllWithStatus('q', [{ title: 'A', snippet: 'a' }]);
      await r.scoreAllWithStatus('q', [{ title: 'A', snippet: 'a' }]);
      const warnings = stderr.mock.calls.filter((call) =>
        call[0]?.toString().includes('[rerank] WARNING: rerank did not run'),
      );
      assert.strictEqual(
        warnings.length,
        2,
        'only cached load failures are deduplicated, never inference errors',
      );
    } finally {
      stderr.mockRestore();
    }
  });
});

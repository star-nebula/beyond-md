import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { requireCachedModel } from './helpers/model-cache.js';

delete process.env.RERANKER_MODEL;
delete process.env.OPENAI_API_KEY;
delete process.env.OPENAI_BASE_URL;

const { DEFAULT_RERANKER_MODEL } = await import('../src/runtime/config.js');
const { reranker } = await import('../src/inference/reranker.js');

// Never download during tests: run the real model only when the shared cache has
// it. BMD_REQUIRE_MODEL=1 turns a missing cache into a failure instead of a skip.
const cached = requireCachedModel(DEFAULT_RERANKER_MODEL);

const cases = [
  {
    name: 'English query and English documents, including a second batch',
    query: 'How do internal links connect notes?',
    relevant: 'Internal links connect related notes in a knowledge base.',
    distractors: [
      'Bread is baked in an oven.',
      'The weather forecast predicts rain tomorrow.',
      'A bicycle needs its tires inflated.',
      'The orchestra rehearsed a symphony.',
      'Coffee beans are roasted before brewing.',
    ],
  },
  {
    name: 'Russian query and English documents',
    query: 'Как связать заметки внутренними ссылками?',
    relevant: 'Use internal links to connect related notes.',
    distractors: ['Bread is baked in an oven.', 'The train leaves at noon.'],
  },
  {
    name: 'Chinese query and English documents',
    query: '如何使用内部链接连接笔记？',
    relevant: 'Use internal links to connect related notes.',
    distractors: ['Bread is baked in an oven.', 'The train leaves at noon.'],
  },
  {
    name: 'Chinese query and Chinese documents',
    query: '如何使用内部链接连接笔记？',
    relevant: '使用内部链接连接相关笔记。',
    distractors: ['面包是在烤箱里烤的。', '火车中午出发。'],
  },
] as const;

describe.skipIf(cached === null)('default real GTE reranker', () => {
  it.each(cases)('$name', async ({ query, relevant, distractors }) => {
    const candidates = [relevant, ...distractors].map((snippet, index) => ({
      title: `Document ${index}`,
      snippet,
    }));
    const outcome = await reranker.scoreAllWithStatus(query, candidates);

    // "Model never loaded" and "every document scored the same" both used to look
    // like a violated `scores must vary`. Keep them apart: an unapplied rerank is
    // reported as such, with the load/inference cause.
    if (!outcome.applied) {
      assert.fail(`reranker did not run: ${outcome.error ?? 'unknown cause'}`);
    }

    const scores = outcome.scores;
    assert.strictEqual(scores.length, candidates.length);
    assert.ok(scores.every(Number.isFinite), 'all scores must be finite');
    assert.ok(new Set(scores).size > 1, 'scores must vary across documents');
    assert.ok(scores[0]! > Math.max(...scores.slice(1)), 'relevant document must rank first');
  });

  it('gives a candidate the same score whether scored in a batch or alone', async () => {
    const query = 'How do internal links connect notes?';
    const candidates = [
      { title: 'Relevant', snippet: 'Internal links connect related notes in a knowledge base.' },
      { title: 'Bread', snippet: 'Bread is baked in an oven.' },
      {
        title: 'Long',
        snippet: 'A long document about note taking and internal links. '.repeat(20),
      },
      { title: 'Weather', snippet: 'The weather forecast predicts rain tomorrow.' },
      { title: 'Orchestra', snippet: 'The orchestra rehearsed a symphony.' },
    ];

    const batch = await reranker.scoreAllWithStatus(query, candidates);
    if (!batch.applied) {
      assert.fail(`reranker did not run: ${batch.error ?? 'unknown cause'}`);
    }

    for (const [index, candidate] of candidates.entries()) {
      const single = await reranker.scoreAllWithStatus(query, [candidate]);
      if (!single.applied) {
        assert.fail(`reranker did not run: ${single.error ?? 'unknown cause'}`);
      }
      const batchScore = batch.scores[index]!;
      const singleScore = single.scores[0]!;
      assert.ok(
        Math.abs(batchScore - singleScore) < 1e-5,
        `candidate ${index} drifted: batch=${batchScore} solo=${singleScore}`,
      );
    }
  });
});

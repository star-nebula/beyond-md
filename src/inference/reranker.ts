import { config, DEFAULT_RERANKER_MODEL } from '../runtime/config.js';
import { RerankerDevice } from './reranker-device.js';
import { loadRerankerModel, type RerankerPipeline } from './reranker-model.js';

export interface RerankCandidate {
  title: string;
  chunkText?: string;
  snippet: string;
}

export interface RerankStatus {
  /** Whether a scoring attempt actually ran (false before the first call). */
  attempted: boolean;
  /** Whether the scores came from the model on this attempt. */
  applied: boolean;
  /** Cause when `applied` is false; null otherwise. */
  error: string | null;
}

export interface RerankOutcome extends RerankStatus {
  /** One score per candidate, in input order. All zeros when `applied` is false. */
  scores: number[];
}

export class CrossEncoderReranker {
  private pipeline: RerankerPipeline | null = null;
  private device: RerankerDevice | null = null;
  private loadPromise: Promise<void> | null = null;
  /** First load error for this instance. Later calls replay it without retrying. */
  private loadFailure: { error: unknown } | null = null;
  /** Load failure already written to stderr, so repeated queries do not spam it. */
  private reportedLoadFailure: { error: unknown } | null = null;
  private lastStatus: RerankStatus = { attempted: false, applied: false, error: null };

  constructor(
    public readonly modelName: string,
    private readonly maxLength = modelName === DEFAULT_RERANKER_MODEL ? 256 : 128,
  ) {}

  /** Outcome of the most recent scoring attempt. */
  get status(): RerankStatus {
    return { ...this.lastStatus };
  }

  /**
   * Score all candidates against the query.
   * Returns scores in the same order as the input (NOT reordered).
   * Caller is responsible for sorting and slicing.
   *
   * Never throws: on load or inference failure it writes a warning to stderr,
   * records the cause in `status`, and returns all zeros. Callers that need to
   * distinguish "model did not run" from "every candidate scored 0" must use
   * `scoreAllWithStatus` — the zero-filled array alone cannot tell them apart.
   */
  async scoreAll(query: string, candidates: RerankCandidate[]): Promise<number[]> {
    return (await this.scoreAllWithStatus(query, candidates)).scores;
  }

  /**
   * Like `scoreAll`, but returns whether the model actually produced the scores
   * and why it did not. Never throws. A model-load failure is remembered for the
   * lifetime of this reranker instance (one per process for the shared
   * `reranker`): later queries fail fast with the same cause instead of retrying
   * the load, while a new process starts clean and retries.
   */
  async scoreAllWithStatus(query: string, candidates: RerankCandidate[]): Promise<RerankOutcome> {
    if (candidates.length === 0)
      return { scores: [], attempted: false, applied: true, error: null };

    try {
      let scores: number[];
      if (this.modelName === DEFAULT_RERANKER_MODEL) {
        this.device ??= new RerankerDevice(this.modelName, this.maxLength);
        scores = await this.device.scoreAll(query, candidates, () =>
          this.scoreCpu(query, candidates),
        );
      } else {
        scores = await this.scoreCpu(query, candidates);
      }
      this.lastStatus = { attempted: true, applied: true, error: null };
      return { scores, attempted: true, applied: true, error: null };
    } catch (error) {
      const errorText = describeRerankError(error);
      this.lastStatus = { attempted: true, applied: false, error: errorText };
      // A cached load failure is reported once with its original cause. Every
      // other failure (including inference errors) keeps warning on every call.
      if (!this.isReportedLoadFailure(error)) {
        process.stderr.write(
          `\n[rerank] WARNING: rerank did not run — results are unranked. Cause: ${errorText}\n`,
        );
        if (this.loadFailure && error === this.loadFailure.error)
          this.reportedLoadFailure = this.loadFailure;
      }
      return {
        scores: candidates.map(() => 0),
        attempted: true,
        applied: false,
        error: errorText,
      };
    }
  }

  private async scoreCpu(query: string, candidates: RerankCandidate[]): Promise<number[]> {
    await this.ensureLoaded();
    const inputs = candidates.map((c) => ({
      text: query,
      text_pair: `${c.title}\n\n${c.chunkText ?? c.snippet}`,
    }));

    // Process in sub-batches of four to bound peak attention memory.
    const BATCH_SIZE = 4;
    const outputs: Array<Array<{ label: string; score: number }> | undefined> = [];
    for (let i = 0; i < inputs.length; i += BATCH_SIZE) {
      const batch = inputs.slice(i, i + BATCH_SIZE);
      // Our model adapter returns one label/score array per input.
      // LABEL_1 carries the raw relevance logit for both model paths.
      // Do not cast to a concrete type — noUncheckedIndexedAccess must stay active
      const batchOutputs = (await (
        this.pipeline as (i: unknown[], o?: unknown) => Promise<unknown>
      )(batch, {
        truncation: true,
      })) as Array<Array<{ label: string; score: number }> | undefined>;
      outputs.push(...batchOutputs);
    }

    return candidates.map((_, i) => outputs[i]?.find((x) => x.label === 'LABEL_1')?.score ?? 0);
  }

  private async ensureLoaded(): Promise<void> {
    if (this.pipeline) return;
    // One load verdict per process: a missing or broken model used to pay a
    // network timeout on every query (58 retries in one eval run). Remember the
    // failure for later queries, but leave retrying to the next process so a
    // model installed later is picked up without a permanent negative state.
    if (this.loadFailure) throw this.loadFailure.error;
    if (!this.loadPromise) {
      // Assign loadPromise BEFORE awaiting — prevents race where two concurrent
      // callers both see loadPromise === null and load the model twice.
      const load = Promise.resolve()
        .then(() => this._loadModel())
        .then(
          (p) => {
            this.pipeline = p;
          },
          (error: unknown) => {
            this.loadPromise = null;
            this.loadFailure = { error };
            throw error;
          },
        );
      this.loadPromise = load;
    }
    await this.loadPromise;
  }

  private isReportedLoadFailure(error: unknown): boolean {
    return (
      this.loadFailure !== null &&
      this.reportedLoadFailure === this.loadFailure &&
      error === this.loadFailure.error
    );
  }

  protected _loadModel(): Promise<RerankerPipeline> {
    return loadRerankerModel(this.modelName, this.maxLength, 'cpu');
  }
}

/** Flatten an error and its cause into one line so the warning names the real failure. */
function describeRerankError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? ` (cause: ${error.cause.message})` : '';
  return `${error.name}: ${error.message}${cause}`;
}

/** Module-level singleton imported by searcher.ts. */
export const reranker = new CrossEncoderReranker(config.rerankerModel);

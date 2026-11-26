declare module 'sherpa-onnx-node' {
  interface OfflineStream {
    acceptWaveform(options: { samples: Float32Array; sampleRate: number }): void;
  }

  interface OfflineRecognizerResult {
    text: string;
    lang?: string;
    emotion?: string;
    event?: string;
    tokens?: string[];
    timestamps?: number[];
  }

  interface OfflineRecognizerConfig {
    featConfig?: { sampleRate?: number; featureDim?: number };
    modelConfig?: Record<string, unknown>;
    tokens?: string;
    numThreads?: number;
    provider?: string;
    debug?: number;
  }

  class OfflineRecognizer {
    constructor(config: OfflineRecognizerConfig);
    static createAsync(config: OfflineRecognizerConfig): Promise<OfflineRecognizer>;
    createStream(hotwords?: string): OfflineStream;
    decode(stream: OfflineStream): void;
    decodeAsync(stream: OfflineStream): Promise<OfflineRecognizerResult>;
    getResult(stream: OfflineStream): OfflineRecognizerResult;
  }

  const sherpa: {
    OfflineRecognizer: typeof OfflineRecognizer;
  };

  export { OfflineRecognizer };
  export default sherpa;
}

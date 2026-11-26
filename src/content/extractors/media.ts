import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { OfflineRecognizer } from 'sherpa-onnx-node';
import type { ExtractResult } from './types.js';

const SAMPLE_RATE = 16_000;
const WINDOW_SECONDS = 20;

const SENSE_VOICE_MODEL_FILE = 'model.int8.onnx';
const SENSE_VOICE_TOKENS_FILE = 'tokens.txt';
const SENSE_VOICE_DOWNLOAD_URL =
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/' +
  'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2';

let recognizerPromise: Promise<OfflineRecognizer> | undefined;

function executable(name: 'ffmpeg' | 'ffprobe'): string {
  const configured = name === 'ffmpeg' ? process.env.BMD_FFMPEG_PATH : process.env.BMD_FFPROBE_PATH;
  return configured?.trim() || name;
}

function run(command: string, args: string[], options: { binary?: boolean } = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error: NodeJS.ErrnoException) => {
      reject(
        error.code === 'ENOENT'
          ? new Error(
              `${command} is required for audio/video transcription but was not found on PATH. ` +
                `Install ffmpeg or set BMD_FFMPEG_PATH/BMD_FFPROBE_PATH.`,
            )
          : error,
      );
    });
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(stdout));
      else
        reject(
          new Error(
            `${command} exited with code ${code}: ${Buffer.concat(stderr).toString('utf8').trim()}`,
          ),
        );
    });
    if (!options.binary) child.stdin.end();
  });
}

async function probeMedia(filePath: string): Promise<{ hasAudio: boolean; duration: number }> {
  const output = await run(executable('ffprobe'), [
    '-v',
    'error',
    '-show_entries',
    'stream=codec_type:format=duration',
    '-of',
    'json',
    filePath,
  ]);
  const parsed = JSON.parse(output.toString('utf8')) as {
    streams?: Array<{ codec_type?: string }>;
    format?: { duration?: string };
  };
  return {
    hasAudio: (parsed.streams ?? []).some((stream) => stream.codec_type === 'audio'),
    duration: Number(parsed.format?.duration ?? 0) || 0,
  };
}

async function decodeWindow(filePath: string, start: number): Promise<Float32Array> {
  const output = await run(
    executable('ffmpeg'),
    [
      '-nostdin',
      '-loglevel',
      'error',
      '-ss',
      String(start),
      '-t',
      String(WINDOW_SECONDS),
      '-i',
      filePath,
      '-vn',
      '-ac',
      '1',
      '-ar',
      String(SAMPLE_RATE),
      '-f',
      'f32le',
      '-acodec',
      'pcm_f32le',
      'pipe:1',
    ],
    { binary: true },
  );
  const copy = output.buffer.slice(output.byteOffset, output.byteOffset + output.byteLength);
  return new Float32Array(copy);
}

function senseVoiceModelDir(): string {
  return (
    process.env.BMD_ASR_MODEL_DIR?.trim() ||
    path.join(os.homedir(), '.cache', 'bmd-models', 'sense-voice')
  );
}

/**
 * Fail loudly when the model is missing: an indexing run must never degrade into a
 * silent `fetch failed` after the user has waited through hundreds of files.
 */
function assertSenseVoiceModel(dir: string): void {
  const missing = [SENSE_VOICE_MODEL_FILE, SENSE_VOICE_TOKENS_FILE].filter(
    (file) => !existsSync(path.join(dir, file)),
  );
  if (missing.length === 0) return;
  throw new Error(
    `SenseVoice ASR model is missing from ${dir} (need ${missing.join(', ')}).\n` +
      `Download and extract ${SENSE_VOICE_DOWNLOAD_URL} into that directory, ` +
      `or set BMD_ASR_MODEL_DIR to a directory that already holds the extracted model.`,
  );
}

async function loadSenseVoice(): Promise<OfflineRecognizer> {
  if (recognizerPromise === undefined) {
    // A failed load must not be cached: the user may install the model, or watch mode
    // may run long enough for that, and every later media file deserves a fresh look.
    recognizerPromise = createSenseVoice().catch((error: unknown) => {
      recognizerPromise = undefined;
      throw error;
    });
  }
  return recognizerPromise;
}

function createSenseVoice(): Promise<OfflineRecognizer> {
  const dir = senseVoiceModelDir();
  assertSenseVoiceModel(dir);
  // Imported lazily so the ~200MB native binary and model are only touched when a
  // media file actually needs transcription. The package is CommonJS and only its
  // default export survives ESM interop, so read the class off `default`.
  return import('sherpa-onnx-node').then(({ default: sherpa }) => {
    const Recognizer = sherpa.OfflineRecognizer;
    return new Recognizer({
      featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
      modelConfig: {
        senseVoice: {
          model: path.join(dir, SENSE_VOICE_MODEL_FILE),
          language: 'auto',
          useInverseTextNormalization: 1,
        },
        tokens: path.join(dir, SENSE_VOICE_TOKENS_FILE),
        numThreads: Math.max(1, Math.min(4, os.cpus().length - 1)),
        provider: 'cpu',
        debug: 0,
      },
    });
  });
}

/**
 * SenseVoice reports the detected language as `<|zh|>`; the greeting and trailing
 * event tags are stripped so `meta.lang` stays a plain language code.
 */
function normalizeLang(lang: string | undefined): string | undefined {
  const cleaned = lang?.replace(/^<\|(.+)\|>$/, '$1').trim();
  if (!cleaned || cleaned === 'nospeech') return undefined;
  return cleaned;
}

/** One synchronous inference: SenseVoice decode blocks, so windows can never overlap. */
function transcribeWindow(
  recognizer: OfflineRecognizer,
  audio: Float32Array,
): { text: string; lang?: string } {
  const stream = recognizer.createStream();
  stream.acceptWaveform({ samples: audio, sampleRate: SAMPLE_RATE });
  recognizer.decode(stream);
  const result = recognizer.getResult(stream);
  return { text: result.text ?? '', lang: result.lang };
}

function stamp(seconds: number): string {
  const total = Math.floor(seconds);
  const mm = String(Math.floor(total / 60)).padStart(2, '0');
  const ss = String(total % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

export async function extractMedia(filePath: string): Promise<ExtractResult> {
  const { hasAudio, duration } = await probeMedia(filePath);
  if (!hasAudio) return { text: '', meta: { note: '没有音轨，跳过转写', duration } };

  const recognizer = await loadSenseVoice();
  const lines: string[] = [];
  let previous = '';
  let windows = 0;
  let lang: string | undefined;
  for (let start = 0; start < duration; start += WINDOW_SECONDS) {
    const audio = await decodeWindow(filePath, start);
    if (audio.length === 0) continue;
    const result = transcribeWindow(recognizer, audio);
    const text = result.text.trim();
    windows++;
    if (!text || text === previous) continue;
    previous = text;
    lang ??= normalizeLang(result.lang);
    lines.push(`[${stamp(start)}] ${text}`);
  }

  return {
    text: lines.join('\n'),
    meta: {
      duration: Math.round(duration * 10) / 10,
      windows,
      model: 'sense-voice-int8',
      ...(lang ? { lang } : {}),
    },
  };
}

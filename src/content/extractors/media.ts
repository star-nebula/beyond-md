import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import type { ExtractResult } from './types.js';

const SAMPLE_RATE = 16_000;
const WINDOW_SECONDS = 20;

type AsrPipeline = (
  audio: Float32Array,
  options: { language: string; task: string },
) => Promise<{ text: string }>;

let asrPromise: Promise<AsrPipeline> | undefined;
let inferenceChain: Promise<unknown> = Promise.resolve();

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

async function loadAsr(): Promise<AsrPipeline> {
  asrPromise ??= (async () => {
    const { pipeline, env } = await import('@huggingface/transformers');
    env.cacheDir =
      process.env.BMD_MODEL_CACHE?.trim() || path.join(os.homedir(), '.cache', 'bmd-models');
    const asr = (await pipeline('automatic-speech-recognition', 'onnx-community/whisper-small', {
      dtype: 'q8',
    })) as unknown as AsrPipeline;
    return asr;
  })();
  return asrPromise;
}

/** One ONNX inference at a time: concurrent windows would thrash the CPU session. */
function transcribeWindow(asr: AsrPipeline, audio: Float32Array): Promise<{ text: string }> {
  const next = inferenceChain.then(() => asr(audio, { language: 'zh', task: 'transcribe' }));
  inferenceChain = next.catch(() => undefined);
  return next;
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

  const asr = await loadAsr();
  const lines: string[] = [];
  let previous = '';
  let windows = 0;
  for (let start = 0; start < duration; start += WINDOW_SECONDS) {
    const audio = await decodeWindow(filePath, start);
    if (audio.length === 0) continue;
    const result = await transcribeWindow(asr, audio);
    const text = result.text.trim();
    windows++;
    if (!text || text === previous) continue;
    previous = text;
    lines.push(`[${stamp(start)}] ${text}`);
  }

  return {
    text: lines.join('\n'),
    meta: { duration: Math.round(duration * 10) / 10, windows, model: 'whisper-small' },
  };
}

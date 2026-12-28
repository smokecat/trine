import { join } from 'node:path';
import type { SpeechErrorCode, SpeechMime } from '@trine/core';
import { SPEECH_MAX_AUDIO_BYTES, SPEECH_TIMEOUT_MS } from '@trine/core';

export class SpeechError extends Error {
  constructor(
    readonly code: SpeechErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SpeechError';
  }
}

const MIME_CODES: Record<SpeechMime, number> = {
  'audio/webm': 1,
  'audio/mp4': 2,
  'audio/ogg': 3,
  'audio/wav': 4,
  'audio/amr-wb': 5,
};

const VALID_CODES = new Set<SpeechErrorCode>([
  'no_speech',
  'busy',
  'too_large',
  'too_long',
  'unsupported',
  'timeout',
  'unavailable',
]);

export interface SpeechWorker {
  transcribe(mime: SpeechMime, audio: Buffer, signal: AbortSignal): Promise<string>;
  close(): void;
}

export interface SpeechWorkerOptions {
  script?: string;
  idleMs?: number;
  hardTimeoutMs?: number;
}

const DEFAULT_SCRIPT = join(import.meta.dir, 'speech-asr.py');
const DEFAULT_IDLE_MS = 10 * 60 * 1000;

export async function probeSpeech(
  python: string,
  model: string,
  options: { script?: string; timeoutMs?: number } = {},
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const script = options.script ?? DEFAULT_SCRIPT;
  const timeoutMs = options.timeoutMs ?? 8_000;
  try {
    const child = Bun.spawn([python, '-I', script, '--probe', model], {
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'pipe',
      env: { HF_HUB_OFFLINE: '1', OPENBLAS_NUM_THREADS: '1' },
      cwd: '/',
    });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, timeoutMs);
    timer.unref();
    try {
      const code = await child.exited;
      const stderr = await new Response(child.stderr).text();
      if (code === 0) return { ok: true };
      const detail = stderr.trim().split('\n').at(-1)?.slice(0, 160) || `exit ${code}`;
      return { ok: false, reason: detail };
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Bounded serial local ASR worker.
 *
 * - Keeps at most one Python subprocess alive, automatically recycling it after
 *   idle timeout to release model RAM.
 * - Serializes all stdin/stdout I/O through a single internal chain so concurrent
 *   callers can never interleave frames or share a reader.
 * - Caller cancellation drops the pending promise without killing the worker;
 *   only a true hard timeout or broken pipe kills and respawns the subprocess.
 */
export function createSpeechWorker(
  python: string,
  model: string,
  options: SpeechWorkerOptions = {},
): SpeechWorker {
  const script = options.script ?? DEFAULT_SCRIPT;
  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
  const hardTimeoutMs = options.hardTimeoutMs ?? SPEECH_TIMEOUT_MS + 5_000;

  interface ActiveProc {
    child: ReturnType<typeof Bun.spawn>;
    reader: {
      read(): Promise<{ done: boolean; value?: Uint8Array }>;
      cancel(): Promise<void>;
    };
    sequence: number;
    leftover: Buffer;
  }

  let active: ActiveProc | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let chain: Promise<void> = Promise.resolve();
  let queued = 0;
  const MAX_QUEUED = 2;

  function killWorker(): void {
    clearTimeout(idleTimer);
    idleTimer = undefined;
    const worker = active;
    active = undefined;
    if (worker) {
      try { void worker.reader.cancel(); } catch { /* ignore */ }
      if (worker.child.exitCode === null) {
        try { worker.child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }
  }

  function touchIdle(): void {
    clearTimeout(idleTimer);
    if (!active) return;
    idleTimer = setTimeout(killWorker, idleMs);
    idleTimer.unref();
  }

  function ensureWorker(): ActiveProc {
    if (closed) throw new SpeechError('unavailable', '语音服务已停止。');
    let proc = active;
    if (!proc || proc.child.exitCode !== null) {
      killWorker();
      const child = Bun.spawn([python, '-I', script, model], {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'ignore',
        env: { HF_HUB_OFFLINE: '1', OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '2' },
        cwd: '/',
      });
      proc = {
        child,
        reader: (child.stdout as { getReader(): ActiveProc['reader'] }).getReader(),
        sequence: 0,
        leftover: Buffer.alloc(0),
      };
      active = proc;
    }
    touchIdle();
    return proc;
  }

  async function readLine(worker: ActiveProc): Promise<string> {
    let buf = worker.leftover;
    for (;;) {
      const nl = buf.indexOf(10);
      if (nl !== -1) {
        worker.leftover = buf.subarray(nl + 1);
        return buf.subarray(0, nl).toString('utf8');
      }
      const { done, value } = await worker.reader.read();
      if (done || !value) throw new SpeechError('unavailable', '语音转写进程已退出，请重试。');
      buf = buf.length === 0 ? Buffer.from(value) : Buffer.concat([buf, value]);
      if (buf.length > 128 * 1024) throw new SpeechError('unavailable', '语音转写返回异常。');
    }
  }

  async function runOne(mime: SpeechMime, audio: Buffer): Promise<string> {
    if (audio.length === 0) throw new SpeechError('no_speech', '未检测到有效语音。');
    if (audio.length > SPEECH_MAX_AUDIO_BYTES) throw new SpeechError('too_large', '录音体积超出上限。');
    const mimeCode = MIME_CODES[mime];
    if (mimeCode === undefined) throw new SpeechError('unsupported', '不支持的音频格式。');

    const worker = ensureWorker();
    const id = ++worker.sequence;
    const header = Buffer.alloc(12);
    header.writeUInt32BE(id, 0);
    header.writeUInt32BE(mimeCode, 4);
    header.writeUInt32BE(audio.length, 8);

    let timedOut = false;
    const hardTimer = setTimeout(() => {
      timedOut = true;
      killWorker();
    }, hardTimeoutMs);
    hardTimer.unref();

    try {
      const stdin = worker.child.stdin as { write(data: Uint8Array): unknown; flush(): Promise<unknown> };
      stdin.write(Buffer.concat([header, audio]));
      await stdin.flush();
      const line = await readLine(worker);
      touchIdle();
      const reply = JSON.parse(line) as { id?: unknown; ok?: unknown; text?: unknown; code?: unknown; message?: unknown };
      if (reply.id !== id || typeof reply.ok !== 'boolean') {
        throw new SpeechError('unavailable', '语音转写返回格式异常。');
      }
      if (reply.ok) {
        if (typeof reply.text !== 'string' || !reply.text.trim()) {
          throw new SpeechError('no_speech', '未检测到有效语音。');
        }
        return reply.text.trim();
      }
      const code = typeof reply.code === 'string' && VALID_CODES.has(reply.code as SpeechErrorCode)
        ? (reply.code as SpeechErrorCode)
        : 'unavailable';
      const message = typeof reply.message === 'string' && reply.message.trim()
        ? reply.message.trim().slice(0, 180)
        : '语音转写失败，请重试。';
      throw new SpeechError(code, message);
    } catch (err) {
      if (timedOut) throw new SpeechError('timeout', '语音转写超时，请缩短录音后重试。');
      if (err instanceof SpeechError) {
        // Recoverable domain errors keep the warm worker alive; only transport failures reset it.
        if (err.code === 'unavailable') killWorker();
        throw err;
      }
      killWorker();
      throw new SpeechError('unavailable', '语音转写服务暂不可用，请重试。');
    } finally {
      clearTimeout(hardTimer);
    }
  }

  function transcribe(mime: SpeechMime, audio: Buffer, signal: AbortSignal): Promise<string> {
    if (closed) return Promise.reject(new SpeechError('unavailable', '语音服务已停止。'));
    if (signal.aborted) return Promise.reject(new SpeechError('unavailable', '已取消'));
    if (queued >= MAX_QUEUED) {
      return Promise.reject(new SpeechError('busy', '语音转写队列繁忙，请稍候重试。'));
    }

    // Run serially on the worker; if caller cancels mid-flight, release the buffered
    // audio immediately while letting an already-dispatched worker call finish cleanly.
    queued++;
    let payload: Buffer | null = audio;
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        payload = null;
        reject(new SpeechError('unavailable', '已取消'));
      };
      signal.addEventListener('abort', onAbort, { once: true });

      const task = chain.then(async () => {
        const buf = payload;
        payload = null;
        if (settled || signal.aborted || closed || buf === null) return;
        try {
          const text = await runOne(mime, buf);
          if (!settled && !signal.aborted) {
            settled = true;
            signal.removeEventListener('abort', onAbort);
            resolve(text);
          }
        } catch (err) {
          if (!settled && !signal.aborted) {
            settled = true;
            signal.removeEventListener('abort', onAbort);
            reject(err);
          }
        }
      }).finally(() => {
        queued = Math.max(0, queued - 1);
      });
      chain = task.catch(() => undefined);
    });
  }

  return {
    transcribe,
    close() {
      closed = true;
      killWorker();
    },
  };
}

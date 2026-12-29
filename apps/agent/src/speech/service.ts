import {
  SPEECH_CHALLENGE_MS,
  SPEECH_MAX_AUDIO_BYTES,
  SPEECH_MAX_TEXT_LEN,
  SPEECH_TIMEOUT_MS,
  type SpeechMime,
  type SpeechProfile,
  type SpeechReply,
  type SpeechRequest,
} from '@trine/core';
import { acceptPolishedText, SPEECH_POLISH_TIMEOUT_MS, type SpeechPolisher } from './polish.ts';
import { applyLocalReplacements } from './postprocess.ts';
import { SpeechError } from './worker.ts';

export type SpeechRunner = (
  mime: SpeechMime,
  audio: Buffer,
  signal: AbortSignal,
) => Promise<string>;

export interface SpeechServiceOptions {
  now?: () => number;
  timeoutMs?: number;
  getProfile?: () => SpeechProfile | undefined;
  polisher?: SpeechPolisher;
  polishTimeoutMs?: number;
}

interface Ticket {
  id: string;
  deviceId: string;
  token: string;
  deadline: number;
  timer: ReturnType<typeof setTimeout>;
  abort?: AbortController;
}

const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

function decodeBase64Strict(raw: string): Buffer | null {
  if (raw.length === 0 || raw.length % 4 !== 0 || !B64_RE.test(raw)) return null;
  const buf = Buffer.from(raw, 'base64');
  return buf.length === 0 ? null : buf;
}

/**
 * Online-only speech dictation controller on the agent.
 *
 * - Each transcription requires a fresh single-use challenge (`speech.hello` → `speech.ready`).
 * - `speech.hello` never loads the model or starts ASR.
 * - At most one transcription runs at a time per machine; concurrent requests receive `busy`.
 * - Disconnection, device revocation, or agent stop clears all pending tickets and active runs.
 */
export class SpeechService {
  readonly #tickets = new Map<string, Ticket>();
  #active: Ticket | null = null;
  readonly #now: () => number;
  readonly #timeoutMs: number;
  readonly #getProfile?: () => SpeechProfile | undefined;
  readonly #polisher?: SpeechPolisher;
  readonly #polishTimeoutMs: number;

  constructor(
    private readonly send: (deviceId: string, body: SpeechReply) => boolean,
    private readonly run: SpeechRunner,
    optionsOrNow: SpeechServiceOptions | (() => number) = {},
    timeoutMs = SPEECH_TIMEOUT_MS,
  ) {
    const opts: SpeechServiceOptions =
      typeof optionsOrNow === 'function' ? { now: optionsOrNow, timeoutMs } : optionsOrNow;
    this.#now = opts.now ?? Date.now;
    this.#timeoutMs = opts.timeoutMs ?? timeoutMs;
    this.#getProfile = opts.getProfile;
    this.#polisher = opts.polisher;
    this.#polishTimeoutMs = opts.polishTimeoutMs ?? SPEECH_POLISH_TIMEOUT_MS;
  }

  get busy(): number {
    return this.#active === null ? 0 : 1;
  }

  receive(deviceId: string, request: SpeechRequest): void {
    const { id } = request;
    if (request.type === 'speech.hello') {
      let perDevice = 0;
      for (const existing of this.#tickets.values()) {
        if (existing.deviceId === deviceId) {
          if (existing.id === id && !existing.abort && this.#now() < existing.deadline) {
            // Idempotent hello for the same request ID does not consume extra quota.
            this.send(deviceId, { type: 'speech.ready', id, token: existing.token });
            return;
          }
          perDevice++;
        }
      }
      if (perDevice >= 4 || this.#tickets.size >= 32) {
        this.send(deviceId, { type: 'speech.error', id, code: 'busy', message: '语音请求过多，请稍后重试。' });
        return;
      }
      const token = crypto.randomUUID();
      const timer = setTimeout(() => this.#tickets.delete(token), SPEECH_CHALLENGE_MS);
      timer.unref();
      this.#tickets.set(token, {
        id,
        deviceId,
        token,
        deadline: this.#now() + SPEECH_CHALLENGE_MS,
        timer,
      });
      this.send(deviceId, { type: 'speech.ready', id, token });
      return;
    }

    const t = this.#tickets.get(request.token);
    if (!t || t.deviceId !== deviceId || t.id !== id) return;
    if (request.type === 'speech.cancel' || this.#now() >= t.deadline) {
      this.#finish(t);
      return;
    }
    if (t.abort) return; // Already consumed.

    if (this.#active !== null) {
      this.#finish(t);
      this.send(deviceId, { type: 'speech.error', id, code: 'busy', message: '正在转写另一段语音，请稍候重试。' });
      return;
    }

    const audio = decodeBase64Strict(request.audio);
    if (!audio) {
      this.#finish(t);
      this.send(deviceId, { type: 'speech.error', id, code: 'unsupported', message: '音频数据无效，请重新录制。' });
      return;
    }
    if (audio.length > SPEECH_MAX_AUDIO_BYTES) {
      this.#finish(t);
      this.send(deviceId, { type: 'speech.error', id, code: 'too_large', message: '录音体积超出单次上限。' });
      return;
    }

    const abort = new AbortController();
    t.abort = abort;
    this.#active = t;
    clearTimeout(t.timer);
    t.deadline = this.#now() + this.#timeoutMs;
    t.timer = setTimeout(() => {
      if (this.#active !== t) return;
      this.#finish(t);
      this.send(deviceId, { type: 'speech.error', id, code: 'timeout', message: '语音转写超时，请重试。' });
    }, this.#timeoutMs);
    t.timer.unref();

    void this.#transcribe(t, request.mime, audio, abort, request.polish, request.contextTerms ?? []);
  }

  async #transcribe(
    t: Ticket,
    mime: SpeechMime,
    audio: Buffer,
    abort: AbortController,
    polishOpt: boolean | undefined,
    contextTerms: readonly string[],
  ): Promise<void> {
    try {
      const rawAsr = (await this.run(mime, audio, abort.signal)).trim();
      if (abort.signal.aborted || this.#active !== t) return;
      if (!rawAsr) {
        this.send(t.deviceId, { type: 'speech.error', id: t.id, code: 'no_speech', message: '未检测到有效语音。' });
        return;
      }
      // Local ASR already succeeded: disarm the ASR timeout so a slow polisher
      // can never discard a completed local transcript with a `timeout` error.
      clearTimeout(t.timer);

      const profile = this.#getProfile?.();
      const localText = applyLocalReplacements(rawAsr, profile?.replacements ?? []).trim();
      if (!localText) {
        this.send(t.deviceId, { type: 'speech.error', id: t.id, code: 'no_speech', message: '未检测到有效语音。' });
        return;
      }
      if (localText.length > SPEECH_MAX_TEXT_LEN) {
        this.send(t.deviceId, { type: 'speech.error', id: t.id, code: 'too_long', message: '转写结果过长，请分段录音。' });
        return;
      }

      // Require BOTH explicit client opt-in (keeps old clients that don't understand
      // `rawText` strictly local) AND the current shared agent setting (so disabling
      // polish on another device takes effect immediately even for in-flight recordings).
      const wantPolish = polishOpt === true && (profile ? profile.polishDefault === true : true);
      let finalText = localText;
      let rawText: string | undefined;

      if (wantPolish && this.#polisher) {
        const polishAbort = new AbortController();
        const onOuterAbort = () => polishAbort.abort();
        abort.signal.addEventListener('abort', onOuterAbort, { once: true });
        let polishTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          const candidate = await Promise.race<string | undefined>([
            this.#polisher(
              { transcript: localText, vocab: profile?.vocab ?? [], contextTerms },
              polishAbort.signal,
            ).catch(() => undefined),
            new Promise<undefined>((resolve) => {
              polishTimer = setTimeout(() => {
                polishAbort.abort();
                resolve(undefined);
              }, this.#polishTimeoutMs);
              polishTimer.unref();
            }),
          ]);
          if (abort.signal.aborted || this.#active !== t) return;
          const accepted = acceptPolishedText(localText, candidate);
          if (accepted && accepted !== localText) {
            finalText = accepted;
            rawText = localText;
          }
        } finally {
          clearTimeout(polishTimer);
          abort.signal.removeEventListener('abort', onOuterAbort);
        }
      }

      if (abort.signal.aborted || this.#active !== t) return;
      this.send(t.deviceId, {
        type: 'speech.done',
        id: t.id,
        text: finalText,
        ...(rawText !== undefined ? { rawText } : {}),
      });
    } catch (err) {
      if (abort.signal.aborted || this.#active !== t) return;
      if (err instanceof SpeechError) {
        this.send(t.deviceId, { type: 'speech.error', id: t.id, code: err.code, message: err.message });
      } else {
        this.send(t.deviceId, { type: 'speech.error', id: t.id, code: 'unavailable', message: '语音转写失败，请重试。' });
      }
    } finally {
      this.#finish(t);
    }
  }

  #finish(t: Ticket): void {
    this.#tickets.delete(t.token);
    clearTimeout(t.timer);
    if (this.#active === t) this.#active = null;
    t.abort?.abort();
  }

  clear(deviceId?: string): void {
    for (const t of [...this.#tickets.values()]) {
      if (!deviceId || t.deviceId === deviceId) this.#finish(t);
    }
  }
}

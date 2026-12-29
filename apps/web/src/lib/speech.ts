import {
  SPEECH_MAX_AUDIO_B64,
  SPEECH_MAX_CONTEXT_TERMS,
  SPEECH_MAX_TERM_LEN,
  SPEECH_TIMEOUT_MS,
  type SpeechErrorCode,
  type SpeechMime,
  type SpeechReply,
  type SpeechRequest,
} from '@trine/core/protocol';
import type { Clock } from './adapters.ts';

export class SpeechClientError extends Error {
  constructor(
    readonly code: SpeechErrorCode | 'disconnected' | 'cancelled',
    message: string,
  ) {
    super(message);
    this.name = 'SpeechClientError';
  }
}

export interface SpeechResult {
  text: string;
  rawText?: string | undefined;
}

export interface SpeechTranscribeOptions {
  polish?: boolean | undefined;
  contextTerms?: readonly string[] | undefined;
}

const DISCONNECTED_MSG = '与机器的在线连接已断开，恢复后可重试。';

interface PendingSpeech {
  machineId: string;
  receive(reply: SpeechReply): void;
  disconnect(): void;
}

/** Online-only single-frame dictation channel over `live` frames. */
export class SpeechChannel {
  readonly #pending = new Map<string, PendingSpeech>();

  constructor(
    private readonly clock: Clock,
    private readonly uuid: () => string,
    private readonly send: (machineId: string, body: SpeechRequest) => boolean,
  ) {}

  transcribe(
    machineId: string,
    mime: SpeechMime,
    audioBase64: string,
    signal: AbortSignal,
    options: SpeechTranscribeOptions = {},
  ): Promise<SpeechResult> {
    if (!audioBase64) {
      return Promise.reject(new SpeechClientError('no_speech', '未录制到有效音频。'));
    }
    if (audioBase64.length > SPEECH_MAX_AUDIO_B64) {
      return Promise.reject(new SpeechClientError('too_large', '录音体积超出单次上限，请缩短后重试。'));
    }
    if (signal.aborted) {
      return Promise.reject(new SpeechClientError('cancelled', '已取消'));
    }

    const contextTerms = options.contextTerms
      ?.map((t) => t.trim())
      .filter((t) => t.length > 0 && t.length <= SPEECH_MAX_TERM_LEN)
      .slice(0, SPEECH_MAX_CONTEXT_TERMS);

    const id = this.uuid();
    return new Promise<SpeechResult>((resolve, reject) => {
      let token: string | undefined;
      let timer: unknown;

      const finish = (err: SpeechClientError | null, res?: SpeechResult) => {
        if (!this.#pending.delete(id)) return;
        this.clock.clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve(res ?? { text: '' });
      };

      const onAbort = () => {
        finish(new SpeechClientError('cancelled', '已取消'));
        if (token) this.send(machineId, { type: 'speech.cancel', id, token });
      };

      this.#pending.set(id, {
        machineId,
        disconnect: () => finish(new SpeechClientError('disconnected', DISCONNECTED_MSG)),
        receive: (reply) => {
          if (reply.type === 'speech.error') {
            return finish(new SpeechClientError(reply.code, reply.message));
          }
          if (reply.type === 'speech.ready') {
            if (token) return;
            token = reply.token;
            this.clock.clearTimeout(timer);
            timer = this.clock.setTimeout(() => {
              finish(new SpeechClientError('timeout', '语音转写超时，请重试。'));
              if (token) this.send(machineId, { type: 'speech.cancel', id, token });
            }, SPEECH_TIMEOUT_MS + 5_000);
            const payload: Extract<SpeechRequest, { type: 'speech.transcribe' }> = {
              type: 'speech.transcribe',
              id,
              token,
              mime,
              audio: audioBase64,
              ...(options.polish !== undefined ? { polish: options.polish } : {}),
              ...(contextTerms && contextTerms.length > 0 ? { contextTerms } : {}),
            };
            if (!this.send(machineId, payload)) {
              finish(new SpeechClientError('disconnected', DISCONNECTED_MSG));
            }
            return;
          }
          if (!token) return;
          if (reply.type === 'speech.done') {
            return finish(null, {
              text: reply.text,
              ...(reply.rawText !== undefined ? { rawText: reply.rawText } : {}),
            });
          }
        },
      });

      signal.addEventListener('abort', onAbort, { once: true });
      timer = this.clock.setTimeout(
        () => finish(new SpeechClientError('timeout', '语音服务未响应，请检查机器连接后重试。')),
        12_000,
      );
      if (!this.send(machineId, { type: 'speech.hello', id })) {
        finish(new SpeechClientError('disconnected', DISCONNECTED_MSG));
      }
    });
  }

  receive(machineId: string, reply: SpeechReply): void {
    const req = this.#pending.get(reply.id);
    if (req?.machineId === machineId) req.receive(reply);
  }

  close(machineId?: string): void {
    for (const req of [...this.#pending.values()]) {
      if (!machineId || req.machineId === machineId) req.disconnect();
    }
  }
}

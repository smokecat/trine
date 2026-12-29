import { z } from 'zod';

/**
 * Single-frame online-only speech dictation over `live` frames.
 *
 * `LiveFrame.ciphertext` is capped at 512 KiB (base64url). A 280 KiB raw audio
 * payload base64-encodes to ~373 KiB inside the JSON body, leaving comfortable
 * headroom under the 512 KiB outer ciphertext cap (~500 KiB worst case) without
 * requiring chunking or relay changes. At 24-32 kbps Opus/AAC, 280 KiB covers
 * ~60-90 seconds of speech.
 */
export const SPEECH_MAX_AUDIO_BYTES = 280 * 1024;
export const SPEECH_MAX_AUDIO_B64 = Math.ceil(SPEECH_MAX_AUDIO_BYTES / 3) * 4;
export const SPEECH_MAX_DURATION_SEC = 60;
export const SPEECH_MAX_TEXT_LEN = 16_000;
export const SPEECH_MAX_CONTEXT_TERMS = 40;
export const SPEECH_MAX_TERM_LEN = 48;
export const SPEECH_CHALLENGE_MS = 15_000;
export const SPEECH_TIMEOUT_MS = 35_000;

const id = z.string().uuid();

export const SpeechMimeSchema = z.enum([
  'audio/webm',
  'audio/mp4',
  'audio/ogg',
  'audio/wav',
  'audio/amr-wb',
]);
export type SpeechMime = z.infer<typeof SpeechMimeSchema>;

export const SpeechErrorCodeSchema = z.enum([
  'no_speech',
  'busy',
  'too_large',
  'too_long',
  'unsupported',
  'timeout',
  'unavailable',
]);
export type SpeechErrorCode = z.infer<typeof SpeechErrorCodeSchema>;

/**
 * Fresh, single-use challenge per transcription request.
 * Replaying `speech.hello` never loads a model or runs ASR.
 */
export const SpeechRequestSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('speech.hello'), id }).strict(),
  z.object({
    type: z.literal('speech.transcribe'),
    id,
    token: id,
    mime: SpeechMimeSchema,
    audio: z.string().min(1).max(SPEECH_MAX_AUDIO_B64),
    polish: z.boolean().optional(),
    contextTerms: z.array(z.string().trim().min(1).max(SPEECH_MAX_TERM_LEN)).max(SPEECH_MAX_CONTEXT_TERMS).optional(),
  }).strict(),
  z.object({ type: z.literal('speech.cancel'), id, token: id }).strict(),
]);
export type SpeechRequest = z.infer<typeof SpeechRequestSchema>;

export const SpeechReplySchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('speech.ready'), id, token: id }).strict(),
  z.object({
    type: z.literal('speech.done'),
    id,
    text: z.string().min(1).max(SPEECH_MAX_TEXT_LEN),
    /** 仅当启用文本润色且改写了本地转写原文时返回，供前端一键恢复原文 */
    rawText: z.string().min(1).max(SPEECH_MAX_TEXT_LEN).optional(),
  }).strict(),
  z.object({
    type: z.literal('speech.error'),
    id,
    code: SpeechErrorCodeSchema,
    message: z.string().min(1).max(200),
  }).strict(),
]);
export type SpeechReply = z.infer<typeof SpeechReplySchema>;

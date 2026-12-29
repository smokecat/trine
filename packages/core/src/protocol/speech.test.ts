import { describe, expect, test } from 'bun:test';
import {
  generateKeyPair,
  LiveFrameSchema,
  MachineInfoSchema,
  openLive,
  sealLive,
  sodiumReady,
  SPEECH_MAX_AUDIO_BYTES,
  SPEECH_MAX_CONTEXT_TERMS,
  SPEECH_MAX_DURATION_SEC,
  SPEECH_MAX_TERM_LEN,
  SpeechProfileSchema,
  SpeechReplySchema,
  SpeechRequestSchema,
} from '../index.ts';

describe('speech live protocol', () => {
  test('validates speech requests and replies with disjoint types', () => {
    const id = crypto.randomUUID();
    const token = crypto.randomUUID();
    expect(SpeechRequestSchema.parse({ type: 'speech.hello', id }).type).toBe('speech.hello');
    expect(
      SpeechRequestSchema.parse({
        type: 'speech.transcribe',
        id,
        token,
        mime: 'audio/webm',
        audio: 'AAAA',
      }).type,
    ).toBe('speech.transcribe');
    expect(SpeechRequestSchema.parse({ type: 'speech.cancel', id, token }).type).toBe('speech.cancel');

    expect(SpeechReplySchema.parse({ type: 'speech.ready', id, token }).type).toBe('speech.ready');
    expect(SpeechReplySchema.parse({ type: 'speech.done', id, text: '你好 world' }).type).toBe('speech.done');
    expect(
      SpeechReplySchema.parse({ type: 'speech.error', id, code: 'no_speech', message: '未检测到语音' }).type,
    ).toBe('speech.error');

    expect(() => SpeechReplySchema.parse({ type: 'speech.done', id, text: '' })).toThrow();
    expect(() => SpeechRequestSchema.parse({ type: 'speech.ready', id, token })).toThrow();
    expect(() =>
      SpeechRequestSchema.parse({ type: 'speech.transcribe', id, token, mime: 'audio/flac', audio: 'AA' }),
    ).toThrow();
  });

  test('max-sized single-frame audio fits inside LiveFrameSchema 512 KiB ciphertext cap', async () => {
    await sodiumReady();
    const client = generateKeyPair();
    const agent = generateKeyPair();
    const id = crypto.randomUUID();
    const token = crypto.randomUUID();
    const raw = Buffer.alloc(SPEECH_MAX_AUDIO_BYTES, 0x5a);
    const contextTerms = Array.from({ length: SPEECH_MAX_CONTEXT_TERMS }, (_, i) =>
      `term${i}_${'x'.repeat(SPEECH_MAX_TERM_LEN - 8)}`.slice(0, SPEECH_MAX_TERM_LEN),
    );
    const body = SpeechRequestSchema.parse({
      type: 'speech.transcribe',
      id,
      token,
      mime: 'audio/mp4',
      audio: raw.toString('base64'),
      polish: true,
      contextTerms,
    });
    const route = { machineId: 'm'.repeat(64), deviceId: 'd'.repeat(64) };
    const frame = sealLive(route, body, agent.publicKey, client.secretKey);
    const parsed = LiveFrameSchema.parse(frame);
    expect(parsed.ciphertext.length).toBeLessThanOrEqual(512 * 1024);

    const opened = SpeechRequestSchema.parse(openLive(parsed, client.publicKey, agent.secretKey));
    expect(opened).toEqual(body);
  });

  test('MachineInfoSchema accepts optional speech capability with profile and polish flag', () => {
    const profile = SpeechProfileSchema.parse({
      revision: crypto.randomUUID(),
      vocab: ['SeeSaw', 'Trine'],
      replacements: [{ from: '西扫', to: 'SeeSaw' }],
      polishDefault: false,
    });
    const info = MachineInfoSchema.parse({
      name: 'dev',
      platform: 'linux',
      osVersion: '6.1',
      agentVersion: '0.39.0',
      claudeVersion: '2.0.0',
      activeSessionCount: 0,
      speech: {
        maxAudioBytes: SPEECH_MAX_AUDIO_BYTES,
        maxDurationSec: SPEECH_MAX_DURATION_SEC,
        polishAvailable: true,
        profile,
      },
    });
    expect(info.speech?.profile).toEqual(profile);
    expect(info.speech?.polishAvailable).toBe(true);
  });
});

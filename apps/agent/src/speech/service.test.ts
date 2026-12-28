import { describe, expect, test } from 'bun:test';
import { SPEECH_MAX_AUDIO_BYTES, type SpeechReply } from '@trine/core';
import { SpeechService } from './service.ts';
import { SpeechError } from './worker.ts';

describe('SpeechService', () => {
  test('issues one-use challenge and transcribes once; replay is ignored', async () => {
    const replies: Array<{ deviceId: string; body: SpeechReply }> = [];
    let runs = 0;
    const svc = new SpeechService(
      (deviceId, body) => {
        replies.push({ deviceId, body });
        return true;
      },
      async (mime, audio) => {
        runs++;
        return `${mime}:${audio.toString('utf8')}`;
      },
    );

    const id = crypto.randomUUID();
    svc.receive('dev-1', { type: 'speech.hello', id });
    expect(runs).toBe(0);
    expect(replies).toHaveLength(1);
    const ready = replies[0]!.body;
    expect(ready.type).toBe('speech.ready');
    if (ready.type !== 'speech.ready') throw new Error('expected ready');

    const audio = Buffer.from('hello').toString('base64');
    svc.receive('dev-1', { type: 'speech.transcribe', id, token: ready.token, mime: 'audio/webm', audio });
    // Replaying the same token or from another device is ignored.
    svc.receive('dev-1', { type: 'speech.transcribe', id, token: ready.token, mime: 'audio/webm', audio });
    svc.receive('dev-2', { type: 'speech.transcribe', id, token: ready.token, mime: 'audio/webm', audio });

    await Bun.sleep(10);
    expect(runs).toBe(1);
    expect(svc.busy).toBe(0);
    expect(replies.at(-1)?.body).toEqual({ type: 'speech.done', id, text: 'audio/webm:hello' });
  });

  test('rejects concurrent transcription with busy and maps SpeechError codes', async () => {
    const replies: Array<{ deviceId: string; body: SpeechReply }> = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });

    const svc = new SpeechService(
      (deviceId, body) => {
        replies.push({ deviceId, body });
        return true;
      },
      async (_mime, audio) => {
        if (audio.toString() === 'wait') {
          await gate;
          return 'first';
        }
        throw new SpeechError('no_speech', '未检测到有效语音。');
      },
    );

    const id1 = crypto.randomUUID();
    const id2 = crypto.randomUUID();
    svc.receive('dev-1', { type: 'speech.hello', id: id1 });
    svc.receive('dev-2', { type: 'speech.hello', id: id2 });
    const t1 = (replies[0]!.body as Extract<SpeechReply, { type: 'speech.ready' }>).token;
    const t2 = (replies[1]!.body as Extract<SpeechReply, { type: 'speech.ready' }>).token;

    svc.receive('dev-1', { type: 'speech.transcribe', id: id1, token: t1, mime: 'audio/webm', audio: Buffer.from('wait').toString('base64') });
    expect(svc.busy).toBe(1);

    svc.receive('dev-2', { type: 'speech.transcribe', id: id2, token: t2, mime: 'audio/webm', audio: Buffer.from('second').toString('base64') });
    expect(replies.at(-1)).toEqual({
      deviceId: 'dev-2',
      body: { type: 'speech.error', id: id2, code: 'busy', message: '正在转写另一段语音，请稍候重试。' },
    });

    release();
    await Bun.sleep(10);
    expect(svc.busy).toBe(0);

    const id3 = crypto.randomUUID();
    svc.receive('dev-1', { type: 'speech.hello', id: id3 });
    const t3 = (replies.at(-1)!.body as Extract<SpeechReply, { type: 'speech.ready' }>).token;
    svc.receive('dev-1', { type: 'speech.transcribe', id: id3, token: t3, mime: 'audio/mp4', audio: Buffer.from('silent').toString('base64') });
    await Bun.sleep(10);
    expect(replies.at(-1)?.body).toMatchObject({ type: 'speech.error', id: id3, code: 'no_speech' });
  });

  test('rejects oversized payload and clears active work on device revoke or disconnect', async () => {
    const replies: Array<{ deviceId: string; body: SpeechReply }> = [];
    let aborted = false;
    const svc = new SpeechService(
      (deviceId, body) => {
        replies.push({ deviceId, body });
        return true;
      },
      async (_mime, _audio, signal) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        }),
    );

    const id1 = crypto.randomUUID();
    svc.receive('dev-1', { type: 'speech.hello', id: id1 });
    const t1 = (replies[0]!.body as Extract<SpeechReply, { type: 'speech.ready' }>).token;
    const tooBig = Buffer.alloc(SPEECH_MAX_AUDIO_BYTES + 1, 1).toString('base64');
    svc.receive('dev-1', { type: 'speech.transcribe', id: id1, token: t1, mime: 'audio/webm', audio: tooBig });
    expect(replies.at(-1)?.body).toMatchObject({ type: 'speech.error', id: id1, code: 'too_large' });

    const id2 = crypto.randomUUID();
    svc.receive('dev-1', { type: 'speech.hello', id: id2 });
    const t2 = (replies.at(-1)!.body as Extract<SpeechReply, { type: 'speech.ready' }>).token;
    svc.receive('dev-1', { type: 'speech.transcribe', id: id2, token: t2, mime: 'audio/webm', audio: Buffer.from('x').toString('base64') });
    expect(svc.busy).toBe(1);
    svc.clear('dev-1');
    expect(svc.busy).toBe(0);
    expect(aborted).toBe(true);
  });

  test('bounds per-device speech.hello tickets and keeps same-id hello idempotent', () => {
    const replies: Array<{ deviceId: string; body: SpeechReply }> = [];
    const svc = new SpeechService(
      (deviceId, body) => {
        replies.push({ deviceId, body });
        return true;
      },
      async () => 'ok',
    );

    const sameId = crypto.randomUUID();
    svc.receive('dev-1', { type: 'speech.hello', id: sameId });
    svc.receive('dev-1', { type: 'speech.hello', id: sameId });
    const r0 = replies[0]!.body as Extract<SpeechReply, { type: 'speech.ready' }>;
    const r1 = replies[1]!.body as Extract<SpeechReply, { type: 'speech.ready' }>;
    expect(r0.token).toBe(r1.token);

    // Fill dev-1's 4-ticket quota; 5th fails with busy, while dev-2 still succeeds.
    for (let i = 0; i < 3; i++) svc.receive('dev-1', { type: 'speech.hello', id: crypto.randomUUID() });
    svc.receive('dev-1', { type: 'speech.hello', id: crypto.randomUUID() });
    expect(replies.at(-1)?.body).toMatchObject({ type: 'speech.error', code: 'busy' });

    svc.receive('dev-2', { type: 'speech.hello', id: crypto.randomUUID() });
    expect(replies.at(-1)?.body.type).toBe('speech.ready');
  });
});

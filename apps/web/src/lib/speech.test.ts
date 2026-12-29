import { describe, expect, test } from 'bun:test';
import { SPEECH_MAX_AUDIO_B64, type SpeechRequest } from '@trine/core/protocol';
import { SpeechChannel, SpeechClientError } from './speech.ts';

function fakeClock() {
  let nextId = 1;
  const timers = new Map<number, () => void>();
  return {
    now: () => 0,
    setTimeout(fn: () => void, _ms: number) {
      const id = nextId++;
      timers.set(id, fn);
      return id;
    },
    clearTimeout(handle: unknown) {
      timers.delete(handle as number);
    },
    flushAll() {
      for (const [id, fn] of [...timers]) {
        timers.delete(id);
        fn();
      }
    },
  };
}

describe('SpeechChannel', () => {
  test('completes hello -> ready -> transcribe -> done handshake', async () => {
    const clock = fakeClock();
    const sent: Array<{ machineId: string; body: SpeechRequest }> = [];
    let seq = 0;
    const ch = new SpeechChannel(
      clock,
      () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
      (machineId, body) => {
        sent.push({ machineId, body });
        return true;
      },
    );

    const p = ch.transcribe('m1', 'audio/webm', 'AAAA', new AbortController().signal, {
      polish: true,
      contextTerms: ['SeeSaw', 'ChatView.tsx'],
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.type).toBe('speech.hello');
    const id = sent[0]!.body.id;

    const token = '11111111-1111-4111-8111-111111111111';
    ch.receive('m1', { type: 'speech.ready', id, token });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.body).toEqual({
      type: 'speech.transcribe',
      id,
      token,
      mime: 'audio/webm',
      audio: 'AAAA',
      polish: true,
      contextTerms: ['SeeSaw', 'ChatView.tsx'],
    });

    ch.receive('m1', { type: 'speech.done', id, text: '你好 SeeSaw', rawText: '你好西扫' });
    expect(await p).toEqual({ text: '你好 SeeSaw', rawText: '你好西扫' });
  });

  test('propagates speech.error codes, disconnect, abort cancel and oversize check', async () => {
    const clock = fakeClock();
    const sent: SpeechRequest[] = [];
    let seq = 0;
    const ch = new SpeechChannel(
      clock,
      () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
      (_m, body) => {
        sent.push(body);
        return true;
      },
    );

    await expect(
      ch.transcribe('m1', 'audio/mp4', 'A'.repeat(SPEECH_MAX_AUDIO_B64 + 4), new AbortController().signal),
    ).rejects.toMatchObject({ code: 'too_large' });

    const ac = new AbortController();
    const p1 = ch.transcribe('m1', 'audio/webm', 'AAAA', ac.signal);
    const id1 = sent.at(-1)!.id;
    const tok1 = '22222222-2222-4222-8222-222222222222';
    ch.receive('m1', { type: 'speech.ready', id: id1, token: tok1 });
    ac.abort();
    await expect(p1).rejects.toMatchObject({ code: 'cancelled' });
    expect(sent.at(-1)).toEqual({ type: 'speech.cancel', id: id1, token: tok1 });

    const p2 = ch.transcribe('m1', 'audio/webm', 'AAAA', new AbortController().signal);
    const id2 = sent.at(-1)!.id;
    ch.receive('m1', { type: 'speech.error', id: id2, code: 'busy', message: '忙' });
    await expect(p2).rejects.toBeInstanceOf(SpeechClientError);

    const p3 = ch.transcribe('m1', 'audio/webm', 'AAAA', new AbortController().signal);
    ch.close('m1');
    await expect(p3).rejects.toMatchObject({ code: 'disconnected' });
  });
});

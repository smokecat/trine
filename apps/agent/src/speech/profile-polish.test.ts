import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SpeechReply } from '@trine/core';
import { acceptPolishedText } from './polish.ts';
import { applyLocalReplacements } from './postprocess.ts';
import { SpeechProfileStore } from './profile-store.ts';
import { SpeechService } from './service.ts';

const dirs: string[] = [];
function tempDir() {
  const d = mkdtempSync(join(tmpdir(), 'trine-speech-profile-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('SpeechProfileStore', () => {
  test('creates default profile, normalizes deduped entries, enforces revision conflict and avoids overwriting corrupt file', async () => {
    const dir = tempDir();
    const path = join(dir, 'speech-profile.json');
    const store = await SpeechProfileStore.load(path);
    expect(store).toBeDefined();
    expect(store!.current.polishDefault).toBe(false);

    const rev0 = store!.current.revision;
    const ok = await store!.replace({
      revision: rev0,
      vocab: ['SeeSaw', 'seesaw', 'Trine'],
      replacements: [
        { from: '西扫', to: 'SeeSaw' },
        { from: '西扫', to: 'Duplicate' },
        { from: 'same', to: 'same' },
      ],
      polishDefault: true,
    });
    expect(ok).toBe(true);
    expect(store!.current.vocab).toEqual(['SeeSaw', 'Trine']);
    expect(store!.current.replacements).toEqual([{ from: '西扫', to: 'SeeSaw' }]);
    expect(store!.current.polishDefault).toBe(true);

    // Stale revision fails cleanly.
    expect(
      await store!.replace({ revision: rev0, vocab: [], replacements: [], polishDefault: false }),
    ).toBe(false);

    // Reload from disk preserves data.
    const reloaded = await SpeechProfileStore.load(path);
    expect(reloaded?.current).toEqual(store!.current);

    // Corrupt file returns undefined rather than overwriting.
    writeFileSync(path, '{bad json');
    expect(await SpeechProfileStore.load(path)).toBeUndefined();
  });
});

describe('applyLocalReplacements', () => {
  test('applies CJK literal and ASCII word-boundary rules single-pass longest-first and preserves literal $', () => {
    const rules = [
      { from: '西扫', to: 'SeeSaw' },
      { from: '西扫云', to: 'SeeSaw Cloud' },
      { from: 'trine', to: 'Trine' },
      { from: 'api', to: '$&-API' },
      // Second rule targeting first rule's output must NOT cascade-expand in single pass.
      { from: 'SeeSaw', to: 'EXPANDED-SeeSaw-EXPANDED' },
    ];
    expect(applyLocalReplacements('把西扫云和西扫的trine api和rapid改一下', rules)).toBe(
      '把SeeSaw Cloud和SeeSaw的Trine $&-API和rapid改一下',
    );
  });
});

describe('acceptPolishedText', () => {
  test('rejects empty, meta-refusal, or runaway hallucinated answers', () => {
    expect(acceptPolishedText('帮我查下日志', '')).toBeUndefined();
    expect(acceptPolishedText('帮我查下日志', '抱歉，我无法执行这个操作。')).toBeUndefined();
    expect(acceptPolishedText('帮我查下日志', '好的，我已经帮你查看了日志并发现以下 20 个问题：' + 'x'.repeat(200))).toBeUndefined();
    expect(acceptPolishedText('呃帮我查下西扫的日志', '帮我查下 SeeSaw 的日志。')).toBe('帮我查下 SeeSaw 的日志。');
  });
});

describe('SpeechService local replacements and optional polish', () => {
  test('applies local replacements offline, enforces shared polishDefault, and preserves local text on polish timeout/error', async () => {
    const replies: SpeechReply[] = [];
    let polishMode: 'ok' | 'throw' | 'hang' = 'ok';
    let seenContext: readonly string[] = [];

    const profile = {
      revision: crypto.randomUUID(),
      vocab: ['SeeSaw', 'LiveFrame'],
      replacements: [{ from: '西扫', to: 'SeeSaw' }],
      polishDefault: false,
    };

    const svc = new SpeechService(
      (_dev, body) => {
        replies.push(body);
        return true;
      },
      async () => '呃看一下西扫的live frame',
      {
        getProfile: () => profile,
        polishTimeoutMs: 40,
        polisher: async (input, signal) => {
          seenContext = input.contextTerms;
          if (polishMode === 'throw') throw new Error('boom');
          if (polishMode === 'hang') {
            return new Promise<string | undefined>((resolve) => {
              signal.addEventListener('abort', () => resolve(undefined));
            });
          }
          return '看一下 SeeSaw 的 LiveFrame。';
        },
      },
    );

    const run = async (opts: { polish?: boolean; contextTerms?: string[] } = {}) => {
      const id = crypto.randomUUID();
      svc.receive('dev-1', { type: 'speech.hello', id });
      const ready = replies.at(-1) as Extract<SpeechReply, { type: 'speech.ready' }>;
      svc.receive('dev-1', {
        type: 'speech.transcribe',
        id,
        token: ready.token,
        mime: 'audio/webm',
        audio: Buffer.from('x').toString('base64'),
        ...opts,
      });
      await Bun.sleep(60);
      return replies.at(-1)!;
    };

    // 1. Even if a stale client sends polish=true after another device turned polishDefault off, agent stays strictly local.
    const r1 = await run({ polish: true });
    expect(r1).toMatchObject({ type: 'speech.done', text: '呃看一下SeeSaw的live frame' });
    expect((r1 as Extract<SpeechReply, { type: 'speech.done' }>).rawText).toBeUndefined();

    // 2. When shared polishDefault=true AND client opts in: returns polished text + rawText and passes contextTerms.
    profile.polishDefault = true;
    const r2 = await run({ polish: true, contextTerms: ['ChatView.tsx'] });
    expect(seenContext).toEqual(['ChatView.tsx']);
    expect(r2).toMatchObject({
      type: 'speech.done',
      text: '看一下 SeeSaw 的 LiveFrame。',
      rawText: '呃看一下SeeSaw的live frame',
    });

    // 3. Old client omitting polish stays local and receives no rawText even if polishDefault=true.
    const r2b = await run();
    expect(r2b).toMatchObject({ type: 'speech.done', text: '呃看一下SeeSaw的live frame' });
    expect((r2b as Extract<SpeechReply, { type: 'speech.done' }>).rawText).toBeUndefined();

    // 4. Polish throws or times out: degrades gracefully to local replacement output without failing dictation.
    polishMode = 'throw';
    const r3 = await run({ polish: true });
    expect(r3).toMatchObject({ type: 'speech.done', text: '呃看一下SeeSaw的live frame' });

    polishMode = 'hang';
    const r4 = await run({ polish: true });
    expect(r4).toMatchObject({ type: 'speech.done', text: '呃看一下SeeSaw的live frame' });
  });
});

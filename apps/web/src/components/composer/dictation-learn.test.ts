import { describe, expect, test } from 'bun:test';
import type { TimelineEntry } from '@/lib/reducer.ts';
import { detectCorrection, extractContextTerms } from './dictation-learn.ts';

describe('extractContextTerms', () => {
  test('extracts repo leaf and salient code terms while filtering stop words, hostnames, and secret-like tokens', () => {
    const entries: TimelineEntry[] = [
      {
        kind: 'user',
        id: '1',
        seq: 1,
        ts: 1,
        text: '请帮我看看 SeeSaw 的 ChatView.tsx 和 LiveFrame，不要发 internal.example.com 或 sk-abc123456789 或 api_key_prod 或 9f8e7d6c5b4a',
        local: false,
      },
      {
        kind: 'assistant',
        id: '2',
        seq: 2,
        ts: 2,
        text: '好的，检查了 speech-asr.py 和 SQLite，return true',
        done: true,
        thinking: false,
      },
    ];
    const terms = extractContextTerms('/home/private-user/workspace/seesaw', entries);
    expect(terms).toContain('SeeSaw');
    expect(terms).toContain('ChatView.tsx');
    expect(terms).toContain('LiveFrame');
    expect(terms).toContain('speech-asr.py');
    expect(terms).toContain('SQLite');
    expect(terms).not.toContain('private-user');
    expect(terms).not.toContain('internal.example.com');
    expect(terms).not.toContain('sk-abc123456789');
    expect(terms).not.toContain('api_key_prod');
    expect(terms).not.toContain('9f8e7d6c5b4a');
    expect(terms).not.toContain('return');
  });
});

describe('detectCorrection', () => {
  test('learns localized Latin/mixed proper-noun corrections and ignores ordinary Chinese intent edits', () => {
    expect(detectCorrection('帮我看下西扫的登录', '帮我看下SeeSaw的登录', [])).toEqual({
      from: '西扫',
      to: 'SeeSaw',
    });
    expect(detectCorrection('修一下 trine 的 bug', '修一下 Trine 的 bug', [])).toEqual({
      from: 'trine',
      to: 'Trine',
    });
    // Ordinary Chinese intent change must NOT be suggested as a dictionary rule.
    expect(detectCorrection('把 API 关掉', '把 API 打开', [])).toBeNull();
    expect(detectCorrection('让路克看一下这个接口', '让卢克看一下这个接口', [])).toBeNull();
  });

  test('ignores duplicates, multi-line edits, and full-message rewrites', () => {
    expect(
      detectCorrection('帮我看下西扫的登录', '帮我看下SeeSaw的登录', [{ from: '西扫', to: 'SeeSaw' }]),
    ).toBeNull();
    expect(detectCorrection('看看登录页', '完全重写了需求内容去查数据库', [])).toBeNull();
    expect(detectCorrection('一行\n两行', '一行\n改了', [])).toBeNull();
  });
});

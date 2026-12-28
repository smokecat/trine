import { describe, expect, test } from 'bun:test';
import {
  classifyMicError,
  formatDictationTime,
  insertDictation,
  normalizeSpeechMime,
  pickRecorderMime,
} from './dictation-model.ts';

describe('insertDictation', () => {
  test('appends Chinese directly without forcing newline', () => {
    expect(insertDictation('先检查一下', null, '路由层的逻辑')).toEqual({
      text: '先检查一下路由层的逻辑',
      caret: 11,
    });
  });

  test('adds ASCII space between Latin tokens and avoids overwriting selection', () => {
    expect(insertDictation('fix auth', null, 'timeout')).toEqual({
      text: 'fix auth timeout',
      caret: 16,
    });
    // Accidental selection [0, 3] is preserved; dictation inserts after selection end.
    expect(insertDictation('fix bug', { start: 0, end: 3 }, 'login')).toEqual({
      text: 'fix login bug',
      caret: 9,
    });
  });

  test('handles mixed Chinese and English cleanly', () => {
    expect(insertDictation('请改一下', null, 'Composer.tsx')).toEqual({
      text: '请改一下Composer.tsx',
      caret: 16,
    });
    expect(insertDictation('check ', { start: 6, end: 6 }, 'logs')).toEqual({
      text: 'check logs',
      caret: 10,
    });
  });
});

describe('MIME and error helpers', () => {
  test('picks preferred supported recorder MIME and normalizes variants', () => {
    expect(pickRecorderMime((t) => t === 'audio/mp4')).toEqual({
      mimeType: 'audio/mp4',
      speechMime: 'audio/mp4',
    });
    expect(pickRecorderMime((t) => t.startsWith('audio/webm'))).toEqual({
      mimeType: 'audio/webm;codecs=opus',
      speechMime: 'audio/webm',
    });
    expect(normalizeSpeechMime('audio/webm;codecs=opus')).toBe('audio/webm');
    expect(normalizeSpeechMime('audio/x-m4a')).toBe('audio/mp4');
    expect(normalizeSpeechMime('audio/flac')).toBeNull();
  });

  test('formats timer and classifies microphone errors', () => {
    expect(formatDictationTime(0)).toBe('0:00');
    expect(formatDictationTime(65)).toBe('1:05');
    expect(classifyMicError(Object.assign(new Error('denied'), { name: 'NotAllowedError' }))).toContain('权限');
    expect(classifyMicError(Object.assign(new Error('missing'), { name: 'NotFoundError' }))).toContain('未找到');
  });
});

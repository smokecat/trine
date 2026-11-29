/**
 * SDK 会话信息 → 显示标题的优先级。
 * SDK 已把转录里的 CC 自动标题（ai-title）并进 customTitle（见 titleFromInfo 注释），
 * 所以这里只测 customTitle > 首条输入 > summary 三档。
 */
import { describe, expect, test } from 'bun:test';
import { titleFromInfo } from './manager.ts';

describe('titleFromInfo 优先级', () => {
  const base = { sessionId: 's', summary: '最后一条用户消息', firstPrompt: '首条输入', lastModified: 1 } as never;

  test('用户改名（customTitle）最优先', () => {
    expect(titleFromInfo({ ...(base as object), customTitle: '我的名字', summary: 'x' } as never)).toBe('我的名字');
  });

  test('首条是斜杠命令时不拿它当标题', () => {
    const info = { sessionId: 's', summary: '明天就摊牌去', firstPrompt: '/bujia', lastModified: 1 } as never;
    expect(titleFromInfo(info)).toBe('明天就摊牌去');
  });

  test('没有 customTitle 时回退首条输入，而不是 summary（最后一条用户消息）', () => {
    expect(titleFromInfo(base)).toBe('首条输入');
    expect(titleFromInfo({ sessionId: 's', summary: '最后一条', firstPrompt: '', lastModified: 1 } as never)).toBe(
      '最后一条',
    );
  });
});

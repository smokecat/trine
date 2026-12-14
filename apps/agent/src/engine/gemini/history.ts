/**
 * agy 的历史：`session/load` 在应答之前把整段对话以 session/update 重放出来（agy ≥ 1.5.15 等重放完才应答），
 * 这里把这串更新转成 trine 的 HistoryItem。
 *
 * agy 的会话存在 `~/.gemini/antigravity-cli/conversations/<id>.db`（SQLite + protobuf），不直接解析，只走 ACP。
 * 重放里没有时间戳和消息 id：时间统一用会话的更新时间，id 按位置合成（同一段历史每次读出来一样）。
 */
import type { HistoryItem, ToolResultStatus } from '@trine/core';
import { truncateText } from '../../bridge/history.ts';
import { outputPreview, toSingleLine } from '../../bridge/summarize.ts';
import { acpContentText, commandResult, toolFromAcp } from './tools.ts';

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function chunkText(content: unknown): string | undefined {
  if (!isRecord(content)) return undefined;
  if (content['type'] === 'text' && typeof content['text'] === 'string') return content['text'];
  if (content['type'] === 'image') return '[图片]';
  if (content['type'] === 'resource_link') return str(content['uri']) ?? '';
  return undefined;
}

function statusOf(raw: unknown): ToolResultStatus | undefined {
  if (raw === 'completed') return 'ok';
  if (raw === 'failed') return 'error';
  return undefined;
}

/** 工具结果：摘要 + 预览（run_command 去掉 agy 加的起止时间） */
export function toolResult(update: Rec): { summary: string; preview: string | undefined; failed: boolean } {
  const text = acpContentText(update['content']);
  const command = text === '' ? undefined : commandResult(text);
  if (command !== undefined) {
    return { summary: command.summary, preview: command.output === '' ? undefined : outputPreview(command.output), failed: command.failed };
  }
  return { summary: text === '' ? '' : toSingleLine(text, 120), preview: text === '' ? undefined : outputPreview(text), failed: false };
}

/** 重放的更新（按到达顺序）→ 历史条目 */
export function replayToHistory(sessionId: string, updates: readonly Rec[], ts: number): HistoryItem[] {
  const items: HistoryItem[] = [];
  const tools = new Map<string, number>();
  const prefix = sessionId.slice(0, 8);
  const nextId = (kind: string): string => `${prefix}-${kind}-${items.length}`;
  for (const update of updates) {
    const kind = update['sessionUpdate'];
    if (kind === 'user_message_chunk' || kind === 'agent_message_chunk') {
      const text = chunkText(update['content']);
      if (text === undefined || text === '') continue;
      const want = kind === 'user_message_chunk' ? 'user' : 'assistant';
      const last = items.at(-1);
      // 连续的块属于同一条消息
      if (last !== undefined && last.kind === want) {
        items[items.length - 1] = { ...last, text: last.text + text };
        continue;
      }
      items.push(want === 'user' ? { kind: 'user', id: nextId('u'), text, ts } : { kind: 'assistant', id: nextId('a'), text, ts });
      continue;
    }
    if (kind !== 'tool_call' && kind !== 'tool_call_update') continue;
    const callId = str(update['toolCallId']);
    if (callId === undefined) continue;
    const known = tools.get(callId);
    const status = statusOf(update['status']);
    const result = status === undefined ? undefined : toolResult(update);
    if (known !== undefined) {
      const item = items[known];
      if (item?.kind !== 'tool' || status === undefined || result === undefined) continue;
      items[known] = {
        ...item,
        status: result.failed ? 'error' : status,
        ...(result.summary === '' ? {} : { resultSummary: result.summary }),
        ...(result.preview === undefined ? {} : { outputPreview: result.preview }),
      };
      continue;
    }
    const view = toolFromAcp(update);
    tools.set(callId, items.length);
    items.push({
      kind: 'tool',
      id: callId.slice(0, 256),
      toolName: view.toolName,
      argSummary: view.argSummary,
      ...(view.filePath === undefined ? {} : { filePath: view.filePath }),
      ...(view.argDetail === undefined ? {} : { argDetail: view.argDetail }),
      ...(status === undefined ? {} : { status: result?.failed === true ? 'error' : status }),
      ...(result === undefined || result.summary === '' ? {} : { resultSummary: result.summary }),
      ...(result?.preview === undefined ? {} : { outputPreview: result.preview }),
      ts,
    });
  }
  return items.map((item) => (item.kind === 'tool' ? item : { ...item, text: truncateText(item.text) }));
}

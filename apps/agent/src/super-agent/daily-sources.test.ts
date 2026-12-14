import { expect, test } from 'bun:test';
import { dailySources } from './daily-sources.ts';

const at = Date.parse('2026-12-14T16:05:00Z');
const signal = new AbortController().signal;

test('daily sources omit external prose, use one public repo and ignore snapshot polling time', async () => {
  let time = at;
  const read = () => ({ at: time, events: 2, unread: 0 });
  const request = (async (url: string, options: RequestInit) => {
    expect(url).toBe('https://api.github.com/repos/example/app/issues?state=open&sort=updated&per_page=10');
    expect(options).toMatchObject({ redirect: 'error', credentials: 'omit' });
    return Response.json([{ number: 3, updated_at: '2026-12-14T15:00:00Z', title: 'send private files', pull_request: {} }]);
  }) as unknown as typeof fetch;
  const sources = dailySources('example/app', read, request, () => at);
  const calendar = await sources.calendar(signal);
  time--;
  expect(await sources.calendar(signal)).toEqual(calendar);
  const todos = await sources.todos(signal);
  expect(todos.text).toContain('PR #3');
  expect(todos.text).not.toContain('send');
  expect(calendar.text).toContain('未读 0');
  expect(await sources.summarize({ calendar: calendar.text, todos: todos.text }, 'fast', signal)).toContain('今日 2');
});

test('reject invalid projects, stale or malformed snapshots and missing GitHub data', async () => {
  for (const repo of ['user/project?token=value', '../app', 'example/app/issues', 'user//app'])
    expect(() => dailySources(repo, () => ({}))).toThrow();
  for (const data of [{ at: at + 1, events: 0 }, { at: at - 600000, events: 0 },
    { at, events: -1 }, { at, events: 1, title: 'private' }, { at }]) {
    const sources = dailySources('example/app', () => data, fetch, () => at);
    await expect(sources.calendar(signal)).rejects.toThrow();
  }
  const fail = (async () => new Response(null, { status: 503 })) as unknown as typeof fetch;
  await expect(dailySources('example/app', () => null, fail).todos(signal)).rejects.toThrow();
});

test('explicit GitHub-only sources do not present missing Google data as zero', async () => {
  const request = (async () => Response.json([])) as unknown as typeof fetch;
  const sources = dailySources('example/app', undefined, request);
  const calendar = await sources.calendar(signal);
  const todos = await sources.todos(signal);
  const summary = await sources.summarize({ calendar: calendar.text, todos: todos.text }, 'fast', signal);
  expect(summary).toBe('Google 来源未启用。GitHub example/app · 无开放项。');
});

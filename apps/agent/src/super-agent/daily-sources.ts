import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { BriefSources } from './briefing.ts';

const segment = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/;
export const repository = z.string().refine(value => {
  const parts = value.split('/');
  return parts.length === 2 && parts.every(part => segment.test(part));
});
const count = z.number().int().nonnegative().max(1_000_000_000);
const snapshot = z.strictObject({
  at: z.number().int().positive(),
  events: count,
  unread: count.optional(),
});
const issues = z.array(z.object({
  number: z.number().int().positive(),
  updated_at: z.iso.datetime(),
  pull_request: z.object({}).optional(),
})).max(10);
const day = (at: number) => new Date(at + 8 * 3600000).toISOString().slice(0, 10);

// A separate trusted collector supplies counts only. No Google credentials,
// subjects, descriptions or calendar titles enter the agent.
export function dailySources(repo: string, readSnapshot: ((signal: AbortSignal) => unknown) | undefined,
  request: typeof fetch = fetch, now = Date.now): BriefSources {
  const project = repository.parse(repo);
  return {
    async calendar(signal) {
      if (!readSnapshot) return { version: 'disabled', text: 'Google 来源未启用' };
      const data = snapshot.parse(await readSnapshot(signal));
      const time = now();
      if (data.at > time || time - data.at > 3600000 || day(data.at) !== day(time))
        throw Error('Stale daily snapshot');
      const text = 'Google 日历 · 今日 ' + data.events + ' 项' +
        (data.unread === undefined ? '' : ' · Gmail 收件箱未读 ' + data.unread + ' 封');
      return { version: text, text };
    },
    async todos(signal) {
      const url = 'https://api.github.com/repos/' + project + '/issues?state=open&sort=updated&per_page=10';
      const response = await request(url, { signal, redirect: 'error', credentials: 'omit',
        headers: { 'User-Agent': 'Trine-Briefing' } });
      if (!response.ok) throw Error('GitHub unavailable');
      const rows = issues.parse(await response.json());
      const ids = rows.map(row => (row.pull_request ? 'PR #' : '#') + row.number);
      return {
        version: createHash('sha256').update(JSON.stringify(rows)).digest('hex'),
        text: 'GitHub ' + project + ' · ' + (ids.length ? '最近更新的开放项 ' + ids.join('、') : '无开放项'),
      };
    },
    async summarize({ calendar, todos }) { return calendar + '。' + todos + '。'; },
  };
}

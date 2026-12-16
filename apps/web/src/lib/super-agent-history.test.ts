import { expect, test } from 'bun:test';
import type { SuperQuery } from '@trine/core';
import type { TrineClient } from './client.ts';
import { SuperWorkspace } from './super-agent.ts';

for (const rounds of [10, 100, 10_000]) {
  test(`history reads one bounded page on open and reconnect at ${rounds} rounds`, async () => {
    const topic = crypto.randomUUID();
    const epoch = crypto.randomUUID();
    const cursor = 1 + 2 * rounds;
    const requests: string[] = [];
    const client = {
      connection: { status: 'open' },
      liveGeneration: 1,
      machine: () => ({ online: true, info: { superAgent: { version: 1, enabled: true, historyPage: true } } }),
      async request(_: string, body: { type: string; query?: SuperQuery; token?: string }) {
        const token = 'connection-' + this.liveGeneration;
        requests.push(body.query?.type ?? body.type);
        if (body.type === 'super.open.request') {
          return { type: 'super.open.response', token, epoch, cursor, revision: 1, enabled: true };
        }
        const query = body.query;
        if (query?.type !== 'history' || query.id !== epoch || query.topic !== topic || body.token !== token)
          throw Error('Unexpected history request');
        const last = (query.before ?? cursor + 1) - 1;
        const messages = Array.from({ length: Math.min(rounds, query.limit / 2) }, (_, i) => ({
          cursor: last - 2 * i, at: 0, text: token,
        })).reverse();
        return {
          type: 'super.read.response', epoch, cursor,
          view: {
            type: 'history', id: epoch, selected: topic, cursor, tasks: [], activity: [], messages,
            topics: [{ id: topic, title: 'Synthetic', cursor: 1 }],
            before: messages[0]!.cursor > 3 ? messages[0]!.cursor - 1 : undefined,
          },
        };
      },
    };
    const workspace = new SuperWorkspace(client as unknown as TrineClient, 'synthetic');
    try {
      const latest = await workspace.refresh(topic);
      expect(latest.messages.at(-1)?.cursor).toBe(cursor);
      expect(requests.splice(0)).toEqual(['super.open.request', 'history']);
      await workspace.refresh(topic);
      expect(requests.splice(0)).toEqual(['super.open.request']);
      if (rounds > 30) {
        const before = latest.history!.before!;
        const earlier = await workspace.refresh(topic, undefined, undefined, '', { before }, true);
        expect(earlier.messages.at(-1)?.cursor).toBe(before - 1);
        expect(requests.splice(0)).toEqual(['history']);
      }
      client.liveGeneration++;
      const fresh = await workspace.refresh(topic);
      expect(fresh.messages.at(-1)?.text).toBe('connection-2');
      expect(requests).toEqual(['super.open.request', 'history']);
    } finally {
      workspace.close();
    }
  });
}

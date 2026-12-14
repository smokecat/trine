import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { googleCounts, pinGoogleGrant } from './google-counts.ts';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const at = Date.parse('2026-12-15T01:00:00Z');
const calendar = 'https://www.googleapis.com/auth/calendar.events.owned.readonly';
const gmail = 'https://www.googleapis.com/auth/gmail.metadata';

function fixture(scope = calendar, mail = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'collector-')));
  roots.push(root);
  const file = join(root, 'grant');
  const data = { client_id: 'fixture', client_secret: 'synthetic', refresh_token: 'synthetic', ...(mail && { inbox: true }) };
  writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
  const pin = pinGoogleGrant(file);
  const control = new AbortController();
  const calls: URL[] = [];
  const request = (async (url: string, options: RequestInit) => {
    expect(options.redirect).toBe('error');
    expect(options.signal).toBe(control.signal);
    calls.push(new URL(url));
    if (calls.length === 1) {
      expect(url).toBe('https://oauth2.googleapis.com/token');
      expect(options.method).toBe('POST');
      expect((options.body as URLSearchParams).has('inbox')).toBeFalse();
      expect(options.headers).toBeUndefined();
      return Response.json({ token_type: 'Bearer', access_token: 'fixture', scope });
    }
    expect(options.headers).toEqual({ authorization: 'Bearer fixture' });
    const next = responses.shift();
    if (!next) throw Error('Missing response');
    return next;
  }) as unknown as typeof fetch;
  const responses: Response[] = [];
  return { calls, responses, file, control, run: () => googleCounts(file, pin, control.signal, request, () => at) };
}

test('Singapore day boundaries, primary calendar pagination and inbox counts only', async () => {
  const f = fixture(gmail + ' ' + calendar, true);
  f.responses.push(Response.json({ items: [{ status: 'cancelled' }, { status: 'confirmed' }], nextPageToken: 'p&x' }),
    Response.json({ items: [{ status: 'tentative' }] }), Response.json({ messagesUnread: 0 }));
  expect(await f.run()).toEqual({ at, events: 2, unread: 0 });
  const first = f.calls[1]!;
  expect(first.origin + first.pathname).toBe('https://www.googleapis.com/calendar/v3/calendars/primary/events');
  expect(first.searchParams.get('fields')).toBe('nextPageToken,items(status)');
  expect(first.searchParams.get('timeMin')).toBe('2026-12-14T16:00:00.000Z');
  expect(first.searchParams.get('timeMax')).toBe('2026-12-15T16:00:00.000Z');
  expect(f.calls[2]!.searchParams.get('pageToken')).toBe('p&x');
  expect(f.calls[3]!.href).toBe('https://gmail.googleapis.com/gmail/v1/users/me/labels/INBOX?fields=messagesUnread');
});

test('no mail access by default and no silent scope expansion', async () => {
  const f = fixture();
  f.responses.push(Response.json({ items: [] }));
  expect(await f.run()).toMatchObject({ events: 0 });
  expect(f.calls).toHaveLength(2);
  for (const scope of [gmail, calendar + ' ' + gmail, calendar + ' extra', '']) {
    const bad = fixture(scope);
    await expect(bad.run()).rejects.toThrow();
    expect(bad.calls).toHaveLength(1);
  }
});

test('missing inbox permission blocks a partial grant before reading either source', async () => {
  const f = fixture(calendar, true);
  await expect(f.run()).rejects.toThrow('Unexpected Google permissions');
  expect(f.calls).toHaveLength(1);
});

test('cancelled, rotated and public grants block refresh, missing pages never count as empty', async () => {
  for (const kind of ['cancel', 'rotate', 'public']) {
    const f = fixture();
    if (kind === 'cancel') f.control.abort();
    if (kind === 'rotate') writeFileSync(f.file, '{}');
    if (kind === 'public') chmodSync(f.file, 0o644);
    await expect(f.run()).rejects.toThrow();
    expect(f.calls).toHaveLength(0);
  }
  const f = fixture();
  for (let n = 0; n < 2; n++) f.responses.push(Response.json({ items: [], nextPageToken: 'repeat' }));
  await expect(f.run()).rejects.toThrow('Incomplete calendar');
  expect(f.calls).toHaveLength(3);
});

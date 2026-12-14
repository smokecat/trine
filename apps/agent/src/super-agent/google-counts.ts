import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';

const field = z.string().min(1).max(8192).regex(/^[!-~]+$/);
const grantSchema = z.strictObject({ client_id: field, client_secret: field, refresh_token: field, inbox: z.literal(true).optional() });
export const calendarScope = 'https://www.googleapis.com/auth/calendar.events.owned.readonly';
export const inboxScope = 'https://www.googleapis.com/auth/gmail.metadata';
const tokenSchema = z.object({ access_token: field, token_type: z.literal('Bearer'), scope: z.string() });
const pageSchema = z.object({
  items: z.array(z.object({ status: z.enum(['confirmed', 'tentative', 'cancelled']) })).max(2500),
  nextPageToken: field.optional(),
});
const inboxSchema = z.object({ messagesUnread: z.int().nonnegative().max(1_000_000_000) });

// Only the trusted registration process and isolated collector read this file.
export function privateGoogleFile(file: string) {
  const dir = lstatSync(dirname(file));
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || dir.mode & 0o077 || realpathSync.native(file) !== file)
    throw Error('Private collector directory required');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== dir.uid || stat.mode & 0o077 || stat.size > 32768)
      throw Error('Private collector file required');
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function loadGrant(file: string) {
  try {
    const bytes = privateGoogleFile(file);
    const grant = grantSchema.safeParse(JSON.parse(bytes.toString('utf8')));
    if (!grant.success) throw Error('Invalid collector grant');
    return { grant: grant.data, pin: createHash('sha256').update(bytes).digest('hex') };
  } catch {
    throw Error('Collector grant unavailable');
  }
}

export function pinGoogleGrant(file: string) { return loadGrant(file).pin; }

export async function googleCounts(file: string, pin: string, signal: AbortSignal, request = fetch, now = Date.now) {
  signal.throwIfAborted();
  const { grant, pin: current } = loadGrant(file);
  if (current !== pin) throw Error('Changed Google grant');
  const at = now();
  const start = Math.floor((at + 28800000) / 86400000) * 86400000 - 28800000;
  const options = { signal, redirect: 'error', credentials: 'omit' } as const;
  // The local consent choice is pinned with the grant, never sent as a token parameter.
  const { inbox, ...credentials } = grant;
  const response = await request('https://oauth2.googleapis.com/token', {
    ...options, method: 'POST', body: new URLSearchParams({ ...credentials, grant_type: 'refresh_token' }),
  });
  if (!response.ok) throw Error('Authorization unavailable');
  const auth = tokenSchema.safeParse(await response.json());
  if (!auth.success) throw Error('Invalid token response');
  const scopes = new Set(auth.data.scope.split(' '));
  if (!scopes.has(calendarScope) || scopes.has(inboxScope) !== !!inbox || scopes.size !== (inbox ? 2 : 1))
    throw Error('Unexpected Google permissions');
  const headers = { authorization: 'Bearer ' + auth.data.access_token };
  async function get(url: string) {
    signal.throwIfAborted();
    const result = await request(url, { ...options, headers });
    if (!result.ok) throw Error('Source unavailable');
    return result.json();
  }
  const query = new URLSearchParams({
    timeMin: new Date(start).toISOString(), timeMax: new Date(start + 86400000).toISOString(),
    singleEvents: 'true', showDeleted: 'false', maxResults: '2500', fields: 'nextPageToken,items(status)',
  });
  let events = 0;
  const seen = new Set<string>();
  for (;;) {
    const page = pageSchema.parse(await get('https://www.googleapis.com/calendar/v3/calendars/primary/events?' + query));
    events += page.items.filter(item => item.status !== 'cancelled').length;
    if (!page.nextPageToken) break;
    if (seen.size >= 9 || seen.has(page.nextPageToken)) throw Error('Incomplete calendar');
    seen.add(page.nextPageToken);
    query.set('pageToken', page.nextPageToken);
  }
  const unread = inbox
    ? inboxSchema.parse(await get('https://gmail.googleapis.com/gmail/v1/users/me/labels/INBOX?fields=messagesUnread')).messagesUnread
    : undefined;
  if (pinGoogleGrant(file) !== pin) throw Error('Changed Google grant');
  return { at, events, unread };
}

if (import.meta.main) {
  try {
    const [, , file, pin] = process.argv;
    if (!file || !pin) throw Error();
    console.log(JSON.stringify(await googleCounts(file, pin, AbortSignal.timeout(12000))));
  } catch {
    process.exitCode = 1;
  }
}

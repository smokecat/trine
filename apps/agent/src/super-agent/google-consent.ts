import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { calendarScope, inboxScope, privateGoogleFile } from './google-counts.ts';

const field = z.string().min(1).max(8192).regex(/^[!-~]+$/);
const installed = z.object({ installed: z.object({ client_id: field, client_secret: field }) });
const granted = z.object({ scope: z.string(), refresh_token: field });

export async function authorizeGoogle(client: string, output: string, mail: boolean,
  show: (url: URL) => void, request = fetch, timeout = 180000) {
  const dir = dirname(output);
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.mode & 0o077 || stat.uid !== process.getuid?.() || realpathSync.native(dir) !== dir)
    throw Error('Private output directory required');
  const parsed = installed.safeParse(JSON.parse(privateGoogleFile(client).toString('utf8')));
  if (!parsed.success) throw Error('Invalid desktop client');
  const { client_id, client_secret } = parsed.data.installed;
  const scopes = mail ? [calendarScope, inboxScope] : [calendarScope];
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  const pending = Promise.withResolvers<string>();
  let consumed = false;
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (consumed || req.method !== 'GET' || url.pathname !== '/' ||
          req.headers.get('host') !== '127.0.0.1:' + server.port || url.searchParams.get('state') !== state)
        return new Response(null, { status: 400 });
      consumed = true;
      const code = field.safeParse(url.searchParams.get('code'));
      if (!code.success || url.searchParams.has('error')) pending.reject(Error('Access denied'));
      else pending.resolve(code.data);
      return new Response('Return to the local terminal to check the result.', {
        headers: { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
      });
    },
  });
  const redirect_uri = 'http://127.0.0.1:' + server.port + '/';
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id, redirect_uri, state, response_type: 'code', scope: scopes.join(' '),
    access_type: 'offline', prompt: 'select_account consent', code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  }).toString();
  const timer = setTimeout(() => pending.reject(Error('Consent expired')), timeout);
  let code: string;
  try {
    show(url);
    code = await pending.promise;
  } finally {
    clearTimeout(timer);
    await server.stop();
  }
  const response = await request('https://oauth2.googleapis.com/token', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
    body: new URLSearchParams({ client_id, client_secret, code, redirect_uri, code_verifier: verifier,
      grant_type: 'authorization_code' }),
  });
  if (!response.ok) throw Error('Code exchange failed');
  const grant = granted.safeParse(await response.json());
  if (!grant.success || grant.data.scope.split(' ').sort().join(' ') !== scopes.sort().join(' '))
    throw Error('Incomplete or excessive permissions');
  writeFileSync(output, JSON.stringify({ client_id, client_secret, refresh_token: grant.data.refresh_token, ...(mail && { inbox: true }) }),
    { mode: 0o600, flag: 'wx' });
}

if (import.meta.main) {
  try {
    const [, , client, path, option] = process.argv;
    if (!process.stdout.isTTY || !client || !path || process.argv.length > 5 || (option && option !== '--inbox'))
      throw Error();
    await authorizeGoogle(client, path + '.google.json', option === '--inbox', url => {
      console.log('在可信浏览器中打开以下地址，选择要授权的账号。回调使用本机端口 ' +
        new URL(url.searchParams.get('redirect_uri')!).port + '。\n' + url.href);
    });
    console.log('已保存晨报只读授权。');
  } catch {
    console.error('未能保存授权。请检查桌面客户端文件、目录权限、现有文件和授权范围。');
    process.exitCode = 1;
  }
}

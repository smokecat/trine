import { test, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authorizeGoogle } from './google-consent.ts';
import { calendarScope, inboxScope } from './google-counts.ts';

for (const mode of ['calendar', 'inbox', 'extra', 'denied', 'existing']) {
  test('loopback consent binds the callback and protects the operator file · ' + mode, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'consent-')));
    const input = join(root, 'client');
    const output = join(root, 'counts');
    const client = { client_id: 'synthetic', client_secret: 'private-fixture' };
    let calls = 0;
    let challenge = '';
    const mail = mode === 'inbox';
    const scope = mail ? calendarScope + ' ' + inboxScope : calendarScope;
    const request = (async (endpoint: string, init: RequestInit) => {
      calls++;
      expect(endpoint).toBe('https://oauth2.googleapis.com/token');
      expect(init.redirect).toBe('error');
      const params = init.body as URLSearchParams;
      expect(params.get('code')).toBe('sample');
      expect(createHash('sha256').update(params.get('code_verifier')!).digest('base64url')).toBe(challenge);
      return Response.json({ scope: mode === 'extra' ? scope + ' extra' : scope, refresh_token: 'fixture' });
    }) as unknown as typeof fetch;
    try {
      writeFileSync(input, JSON.stringify({ installed: client }), { mode: 0o600 });
      if (mode === 'existing') writeFileSync(output, 'original');
      let callback!: Promise<void>;
      const result = authorizeGoogle(input, output, mail, url => {
        expect(url.origin).toBe('https://accounts.google.com');
        expect(url.href).not.toContain(client.client_secret);
        expect(url.searchParams.get('scope')).toBe(scope);
        challenge = url.searchParams.get('code_challenge')!;
        const target = new URL(url.searchParams.get('redirect_uri')!);
        expect(target.hostname).toBe('127.0.0.1');
        callback = (async () => {
          target.searchParams.set('state', 'wrong');
          expect((await fetch(target)).status).toBe(400);
          target.searchParams.set('state', url.searchParams.get('state')!);
          target.searchParams.set(mode === 'denied' ? 'error' : 'code', 'sample');
          expect((await fetch(target)).status).toBe(200);
        })();
      }, request, 2000);
      if (mode === 'calendar' || mode === 'inbox') {
        await result;
        expect(statSync(output).mode & 0o777).toBe(0o600);
        expect(JSON.parse(readFileSync(output, 'utf8'))).toEqual({ ...client, refresh_token: 'fixture', ...(mail && { inbox: true }) });
      } else {
        await expect(result).rejects.toThrow();
        if (mode === 'existing') expect(readFileSync(output, 'utf8')).toBe('original');
        else expect(await Bun.file(output).exists()).toBe(false);
      }
      await callback;
      expect(calls).toBe(mode === 'denied' ? 0 : 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

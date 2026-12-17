import { afterEach, expect, test } from 'bun:test';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { cliAccountPin, loginPaths, NativeLogins } from './native-login.ts';
import { NativePolicySchema } from './native-controller.ts';
import { digest } from './native-ledger.ts';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root,{recursive:true,force:true}); });

function home() {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'login-')));
  roots.push(root);
  const paths = loginPaths({},root);
  for (const path of Object.values(paths)) mkdirSync(dirname(path),{recursive:true});
  const save = (expiresAt = Date.now()+600000, accountUuid = 'example', accessToken = 'synthetic') =>
    writeFileSync(paths.claude, JSON.stringify({claudeAiOauth:{accountUuid,organizationUuid:'org',
      accessToken,refreshToken:'must-stay-local',expiresAt,subscriptionType:'pro'}}),{mode:0o600});
  save();
  return {root,paths,save,pin: digest(['claude','example','org'])};
}

test('grant generation is local, pins only named accounts and emits no login data', () => {
  const {root,paths,pin} = home();
  const original = readFileSync(paths.claude,'utf8');
  const run = (...args: string[]) => Bun.spawnSync([process.execPath,join(import.meta.dir,'native-grant.ts'),...args],
    {cwd:root,env:{HOME:root,CLAUDE_CONFIG_DIR:dirname(paths.claude)},stdin:'ignore'});
  const result = run('claude');
  expect(result.exitCode).toBe(0);
  expect(NativePolicySchema.parse(JSON.parse(result.stdout.toString()))).toMatchObject({
    autonomous:true,parallel:true,confirm:[],cliAccounts:{claude:pin},engines:[{engine:'claude',model:'default'}],
  });
  expect(result.stdout.toString()).not.toMatch(/synthetic|must-stay-local|example|org/);
  expect(readFileSync(paths.claude,'utf8')).toBe(original);
  expect(run('claude','codex').exitCode).toBe(1);
  expect(run('claude','claude').exitCode).toBe(1);
  expect(run().exitCode).toBe(1);
});

test('unsafe credentials, API keys and malformed input cannot become a login or diagnostic payload', () => {
  const {paths,root} = home();
  const read = () => cliAccountPin('claude',paths.claude);
  chmodSync(paths.claude,0o644);
  expect(read).toThrow('文件权限');
  chmodSync(paths.claude,0o600);
  linkSync(paths.claude,join(root,'copy'));
  expect(read).toThrow('文件权限');
  rmSync(paths.claude);
  symlinkSync(join(root,'copy'),paths.claude);
  expect(read).toThrow('文件权限');
  for (const raw of ['{"OPENAI_API_KEY":"sensitive"}','sensitive','x'.repeat(140000)]) {
    writeFileSync(paths.codex,raw,{mode:0o600});
    expect(() => cliAccountPin('codex',paths.codex)).toThrow(/^codex 无法读取普通 CLI 订阅登录，请核对登录方式、文件权限和服务账号$/);
  }
});

test('one ordinary refresh for overlapping calls, no fallback on logout or account change', async () => {
  const {paths,save,pin} = home();
  save(1);
  const ready = Promise.withResolvers<void>();
  let attempts = 0;
  const logins = new NativeLogins({claude:pin}, paths, async () => {
    attempts++;
    await ready.promise;
    save(undefined,'example','renewed');
  });
  const cancelled = new AbortController();
  const active = new AbortController().signal;
  const a = logins.acquire('claude',active);
  const b = logins.acquire('claude',cancelled.signal);
  cancelled.abort();
  ready.resolve();
  await expect(b).rejects.toThrow();
  const lease = (await a)!;
  expect(attempts).toBe(1);
  expect(lease.login.token).toBe('renewed');
  expect(JSON.stringify(lease)).not.toContain('must-stay-local');
  expect(await logins.acquire('codex',active)).toBeUndefined();
  save(undefined,'other');
  expect(lease.verify).toThrow('账号与授权不符');
  await expect(logins.acquire('claude',active)).rejects.toThrow('账号与授权不符');
  rmSync(paths.claude);
  await expect(logins.acquire('claude',active)).rejects.toThrow('无法读取');
  expect(attempts).toBe(1);
});

test('recheck after ordinary refresh, including errors and account changes', async () => {
  const {paths,save,pin} = home();
  for (const changed of [false,true]) {
    save(1);
    const logins = new NativeLogins({claude:pin},paths,async () => {
      if (changed) save(undefined,'other');
      else throw Error('sensitive');
    });
    await expect(logins.acquire('claude',new AbortController().signal)).rejects.toThrow(changed ? '账号与授权不符' : '已过期');
  }
});

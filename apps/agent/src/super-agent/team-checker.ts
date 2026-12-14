// Run under one checker identity. Never load this command in the agent.
import { chmodSync, lstatSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import { generateSignKeyPair, signDetached, sodiumReady, verifyDetached } from '@trine/core/crypto';
import { checkSocketDirectory, evaluateDetached, readPacket } from './detached-check.ts';

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw Error('Invalid checker setup');
}

function read(path: string) {
  const stat = lstatSync(path);
  requireValid(realpathSync.native(path) === path && stat.isFile() && stat.nlink === 1 &&
    stat.uid === process.getuid?.() && !(stat.mode & 0o077) && stat.size <= 65536);
  return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
}

async function main() {
  await sodiumReady();
  const [command, name, file, socket, pin, source, ...extra] = process.argv.slice(2);
  const role = z.enum(['review', 'tests']).parse(name);
  requireValid(file && resolve(file) === file && !extra.length);
  const dir = dirname(file);
  requireValid(checkSocketDirectory(file) === process.getuid?.() && !(lstatSync(dir).mode & 0o077));
  if (command === 'init' && socket === undefined) {
    const key = generateSignKeyPair();
    writeFileSync(file, JSON.stringify({ role, ...key }), { mode: 0o600, flag: 'wx' });
    console.log(key.publicKey);
    return;
  }
  requireValid(command === 'serve' && socket && source && pin && /^[a-f0-9]{64}$/.test(pin));
  requireValid(resolve(socket) === socket && Buffer.byteLength(socket) <= 107 &&
    checkSocketDirectory(socket) === process.getuid?.() && !lstatSync(socket, { throwIfNoEntry: false }));
  const key = z.strictObject({ role: z.literal(role), publicKey: z.string(), secretKey: z.string() })
    .parse(JSON.parse(read(file)));
  requireValid(verifyDetached(pin, signDetached(pin, key.secretKey), key.publicKey));
  const program = read(source);
  let busy = false;
  const server = createServer(async (req, res) => {
    res.setHeader('Connection', 'close');
    if (busy || req.method !== 'POST' || req.url !== '/check') {
      res.writeHead(503).end();
      return;
    }
    busy = true;
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    try {
      const input = await readPacket(req, 65536);
      const verdict = await evaluateDetached(role, pin, program, key, input, controller.signal);
      res.end(JSON.stringify(verdict));
    } catch {
      res.writeHead(400).end();
    } finally {
      busy = false;
    }
  });
  server.setTimeout(55000, socket => socket.destroy());
  process.umask(0o077);
  server.listen(socket, () => {
    // Bun 1.3.11 can leave the socket behind after a graceful close.
    const bound = lstatSync(socket);
    server.once('close', () => {
      const current = lstatSync(socket, { throwIfNoEntry: false });
      if (current?.isSocket() && current.dev === bound.dev && current.ino === bound.ino) unlinkSync(socket);
    });
    chmodSync(socket, 0o660);
    console.log('ready');
  });
  const stop = () => server.close();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

main().catch(() => {
  console.error('Checker unavailable. Use init ROLE KEY or serve ROLE KEY SOCKET TEAM_PIN PROGRAM.');
  process.exitCode = 1;
});

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSpeechWorker, probeSpeech, SpeechError } from './worker.ts';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'trine-speech-worker-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const FAKE_ASR = `
import json, os, struct, sys, time

if len(sys.argv) == 3 and sys.argv[1] == "--probe":
    sys.exit(0 if sys.argv[2].endswith("good") else 1)

pid = os.getpid()
while header := sys.stdin.buffer.read(12):
    seq, mime_code, size = struct.unpack(">III", header)
    data = sys.stdin.buffer.read(size)
    tag = data.decode("utf-8", errors="replace")
    if tag == "bad":
        reply = {"id": seq, "ok": False, "code": "unsupported", "message": "音频解码失败"}
    elif tag == "empty":
        reply = {"id": seq, "ok": False, "code": "no_speech", "message": "未检测到有效语音"}
    elif tag.startswith("slow:"):
        time.sleep(float(tag.split(":")[1]))
        reply = {"id": seq, "ok": True, "text": f"slow-{pid}-{mime_code}"}
    else:
        reply = {"id": seq, "ok": True, "text": f"ok:{pid}:{mime_code}:{tag}"}
    sys.stdout.buffer.write((json.dumps(reply) + "\\n").encode("utf-8"))
    sys.stdout.buffer.flush()
`;

describe('speech worker', () => {
  test('probeSpeech reports ok and failure cleanly', async () => {
    const dir = makeTempDir();
    const script = join(dir, 'fake.py');
    writeFileSync(script, FAKE_ASR);

    expect(await probeSpeech('python3', join(dir, 'good'), { script })).toEqual({ ok: true });
    const bad = await probeSpeech('python3', join(dir, 'bad'), { script });
    expect(bad.ok).toBe(false);
  });

  test('reuses warm worker across requests and recoverable decode errors', async () => {
    const dir = makeTempDir();
    const script = join(dir, 'fake.py');
    writeFileSync(script, FAKE_ASR);
    const worker = createSpeechWorker('python3', join(dir, 'good'), { script });
    try {
      const first = await worker.transcribe('audio/webm', Buffer.from('hello'), new AbortController().signal);
      expect(first).toMatch(/^ok:\d+:1:hello$/);
      const pid = first.split(':')[1]!;

      await expect(
        worker.transcribe('audio/mp4', Buffer.from('bad'), new AbortController().signal),
      ).rejects.toThrow(SpeechError);

      // Recoverable decode error must keep the same warm Python process alive.
      const second = await worker.transcribe('audio/mp4', Buffer.from('world'), new AbortController().signal);
      expect(second).toBe(`ok:${pid}:2:world`);
    } finally {
      worker.close();
    }
  });

  test('serializes concurrent callers and preserves warm worker on caller abort', async () => {
    const dir = makeTempDir();
    const script = join(dir, 'fake.py');
    writeFileSync(script, FAKE_ASR);
    const worker = createSpeechWorker('python3', join(dir, 'good'), { script });
    try {
      const warmup = await worker.transcribe('audio/webm', Buffer.from('a'), new AbortController().signal);
      const pid = warmup.split(':')[1]!;

      const ac = new AbortController();
      const slow = worker.transcribe('audio/webm', Buffer.from('slow:0.15'), ac.signal);
      setTimeout(() => ac.abort(), 30);
      await expect(slow).rejects.toThrow(SpeechError);

      // Caller abort should not kill the warm worker.
      const after = await worker.transcribe('audio/ogg', Buffer.from('next'), new AbortController().signal);
      expect(after).toBe(`ok:${pid}:3:next`);
    } finally {
      worker.close();
    }
  });

  test('kills and respawns worker on hard timeout', async () => {
    const dir = makeTempDir();
    const script = join(dir, 'fake.py');
    writeFileSync(script, FAKE_ASR);
    const worker = createSpeechWorker('python3', join(dir, 'good'), { script, hardTimeoutMs: 120 });
    try {
      const warmup = await worker.transcribe('audio/webm', Buffer.from('a'), new AbortController().signal);
      const pid1 = warmup.split(':')[1]!;

      await expect(
        worker.transcribe('audio/webm', Buffer.from('slow:1.0'), new AbortController().signal),
      ).rejects.toMatchObject({ code: 'timeout' });

      const after = await worker.transcribe('audio/webm', Buffer.from('b'), new AbortController().signal);
      const pid2 = after.split(':')[1]!;
      expect(pid2).not.toBe(pid1);
    } finally {
      worker.close();
    }
  });
});

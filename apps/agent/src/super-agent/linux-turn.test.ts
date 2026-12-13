import { expect, test } from 'bun:test';
import { isolatedTurn } from './linux-turn.ts';

const cat = { mounts: [], command: ['/bin/cat'] };
test('rejects revoked turns and invalid mount destinations before launch', async () => {
  await expect(isolatedTurn(cat, 'test', AbortSignal.abort())).rejects.toThrow();
  await expect(isolatedTurn({ ...cat, mounts: [['/usr', '/fixture/../etc']] },
    'test', new AbortController().signal)).rejects.toThrow();
});

// Explicit opt-in on a Linux user manager with bubblewrap and cgroup v2.
const integration = test.skipIf(process.env.TRINE_TEST_CGROUP !== '1');
integration('isolated stdin is data and only bounded UTF-8 output is accepted', async () => {
  const signal = new AbortController().signal;
  const goal = 'first\n$HOME "quotes" 🐈';
  expect(await isolatedTurn(cat, goal, signal)).toBe(goal);
  for (const command of [
    ['/bin/false'], ['/usr/bin/head', '-c', '65536', '/dev/zero'],
    ['/bin/sh', '-c', 'printf "\\377"'],
  ]) await expect(isolatedTurn({ mounts: [], command }, goal, signal)).rejects.toThrow();
}, 15000);

for (const delay of [0, 500]) {
  integration('abort while starting or running at ' + delay + 'ms', async () => {
    const controller = new AbortController();
    const pending = isolatedTurn({ mounts: [], command: ['/bin/sh', '-c',
      'setsid sleep 30 & printf late; wait'] }, 'test', controller.signal);
    setTimeout(() => controller.abort(), delay);
    await expect(pending).rejects.toThrow();
  }, 8000);
}

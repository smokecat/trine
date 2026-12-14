import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from 'node:fs';
import type { ReadAccess, ReadTarget } from './live-actions.ts';
import { actionReceiptMessage } from './synthetic-actions.ts';

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

function version(stat: BigIntStats) {
  if (!stat.isFile() || stat.nlink !== 1n || stat.ino === 0n || stat.size > 65536n)
    throw Error('Invalid staging resource');
  return hash([stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, stat.size].join('/'));
}

// One machine-registered staging manifest. Only its digest can leave the
// adapter. Preview observes metadata without reading any manifest bytes.
export function stagingFile(path: string, labels: Omit<ReadTarget, 'version'>,
  storage: Pick<ReadAccess, 'db' | 'storage'>, sign: (message: string) => Promise<string>): ReadAccess {
  const description = Object.freeze({ ...labels });
  function observe() {
    if (realpathSync.native(path) !== path) throw Error('Invalid staging path');
    return { ...description, version: version(lstatSync(path, { bigint: true })) };
  }
  observe();
  return {
    ...storage, observe,
    async read(scope, challenge) {
      const expected = observe();
      if (scope.action !== 'staging.read' || challenge.action !== scope.action ||
          scope.resourceVersion !== hash(expected.version) || scope.account !== hash(expected.account) ||
          scope.target !== hash(expected.target) ||
          scope.permissions !== hash(JSON.stringify([expected.change, expected.impact])))
        throw Error('Staging scope changed');
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let result: string;
      try {
        const stat = fstatSync(fd, { bigint: true });
        if (version(stat) !== expected.version) throw Error('Staging resource changed');
        const buffer = Buffer.alloc(Number(stat.size) + 1);
        let used = 0;
        while (used < buffer.length) {
          const n = readSync(fd, buffer, used, buffer.length - used, null);
          if (!n) break;
          used += n;
        }
        if (used !== Number(stat.size) || version(fstatSync(fd, { bigint: true })) !== expected.version ||
            observe().version !== expected.version) throw Error('Unstable staging resource');
        result = hash(buffer.subarray(0, used));
      } finally { closeSync(fd); }
      return { result, signature: await sign(actionReceiptMessage(challenge, result)) };
    },
  };
}

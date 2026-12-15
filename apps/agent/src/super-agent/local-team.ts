import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { generateSignKeyPair, signDetached, verifyDetached } from '@trine/core/crypto';
import { isWithin } from '../files/access.ts';
import type { SuperApi } from './api.ts';
import { detachedChecker, detachedProgram, endpoints } from './detached-check.ts';
import { CheckArchive } from './check-archive.ts';
import { developmentApi, type Route } from './engine-team.ts';
import { fingerprint } from './environment.ts';
import { inspectWorkspace, trustedRoute } from './workspace.ts';
import { suiteChecks, suiteVersion } from './suite.ts';
import { openWitness, provisionWitness } from './witness-store.ts';
import type { Step } from './development.ts';

const engines = { implementation: 'codex', samples: 'agy', integration: 'claude' } as const;
const adapter = join(import.meta.dir, 'native-turn.py');
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/);
const engine = z.strictObject({ binary: z.string(), version: name, model: name });
const targetSchema = z.strictObject({
  path: z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,95}\.(?:py|ts|js|go|rs)$/),
  sha256: digest,
});
const registration = z.strictObject({
  format: z.literal('offline-team-v1'),
  projectId: z.uuid(),
  label: z.string().trim().min(1).max(120),
  revision: z.int().positive(),
  expiresAt: z.int().positive(),
  directory: z.string(),
  provider: z.string(),
  profile: z.string(),
  review: z.string(),
  tests: z.string(),
  codex: engine,
  agy: engine.extend({ model: z.literal('default') }),
  claude: engine,
  isolation: z.literal('private-tool-free-no-descendants'),
  transfer: z.literal('goal-to-both-and-results-to-integration'),
  checkers: endpoints.optional(),
  sourceFile: targetSchema.optional(),
  sourceFiles: z.array(targetSchema).min(2).max(4).optional(),
});
const key = z.strictObject({ publicKey: z.string(), secretKey: z.string() });
const stored = z.strictObject({
  home: z.string(),
  slot: z.uuid(),
  pin: digest,
  config: registration,
  review: key.optional(),
  tests: key.optional(),
});
type Config = z.infer<typeof registration>;
const hash = (data: string) => createHash('sha256').update(data).digest('hex');
function check(value: unknown): asserts value {
  if (!value) throw Error('Offline team unavailable');
}

function secure(path: string, directory = false) {
  const stat = lstatSync(path);
  check(
    realpathSync.native(path) === path &&
      stat.uid === process.getuid?.() &&
      !(stat.mode & 0o077) &&
      (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1),
  );
  return stat;
}

function source(path: string) {
  check(secure(path).size <= 65536);
  return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
}

function locations(home: string, path: string, directory: string) {
  check(process.platform === 'linux' && realpathSync.native(home) === home && lstatSync(home).isDirectory());
  secure(dirname(path), true);
  for (const [a, b] of [
    [home, directory],
    [dirname(path), home],
    [dirname(path), directory],
  ] as const)
    check(!isWithin(a, b) && !isWithin(b, a));
  return join(home, 'offline-team');
}

// Native executables can be hundreds of MB. Hash once at open, then fence
// every admission on the same canonical file identity and change timestamp.
function executable(path: string) {
  const identity = () => {
    const s = lstatSync(path, { bigint: true });
    check(
      realpathSync.native(path) === path &&
        s.isFile() &&
        s.size > 0n &&
        s.size <= 1024n ** 3n &&
        (s.mode & 0o111n) !== 0n &&
        (s.mode & 0o002n) === 0n,
    );
    return [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs].join('/');
  };
  const before = identity();
  const h = createHash('sha256');
  const buffer = Buffer.alloc(1024 * 1024);
  const fd = openSync(path, 'r');
  try {
    let n,
      bytes = 0;
    while ((n = readSync(fd, buffer)) > 0) {
      bytes += n;
      check(bytes <= 1024 ** 3);
      h.update(buffer.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  check(identity() === before);
  return { sha: h.digest('hex'), validate: () => check(identity() === before) };
}

// Read only a single operator-selected file. Never expose the checkout or
// ask Git to resolve attributes, hooks, filters or untracked paths.
function readTarget(directory: string, target: NonNullable<Config['sourceFile']>) {
  const path = join(directory, target.path);
  check(realpathSync.native(path) === path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.() &&
      !(stat.mode & 0o022) && stat.size > 0 && stat.size <= 4096);
    const bytes = Buffer.alloc(stat.size + 1);
    check(readSync(fd, bytes) === stat.size);
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, stat.size));
    check(!text.includes('\0') && hash(text) === target.sha256);
    return { path: target.path, text };
  } finally {
    closeSync(fd);
  }
}

function prepare(config: Config) {
  check(config.expiresAt > Date.now() && !(config.sourceFile && config.sourceFiles));
  const pins = config.sourceFiles ?? (config.sourceFile ? [config.sourceFile] : []);
  check(!(pins.length && config.checkers));
  check(new Set(pins.map(pin => pin.path.toLowerCase())).size === pins.length);
  const targets = pins.map(pin => readTarget(config.directory, pin));
  check(targets.reduce((sum, file) => sum + Buffer.byteLength(file.text), 0) <= 4096);
  const review = source(config.review),
    tests = source(config.tests);
  check(review.trim() && tests.trim() && review !== tests);
  const { projectId, revision, directory, profile, provider, isolation, expiresAt } = config;
  check(secure(provider).size <= 65536 && secure(profile).size <= 65536);
  const route = (role: Step) => {
    const engine = engines[role];
    const { binary, version, model } = config[engine];
    const exe = executable(binary);
    const spec = {
      role,
      projectId,
      revision,
      engine,
      version,
      directory,
      mainRoot: directory,
      allowedRoot: directory,
      profile,
      policy: hash(JSON.stringify([config, exe.sha, review, tests])),
      local: {
        command: ['/tools/turn', role, model],
        mounts: [
          [adapter, '/tools/turn'],
          [provider, '/tools/provider.py'],
        ] as const,
      },
    };
    const pin = fingerprint(inspectWorkspace(spec));
    check(pin);
    const trusted = trustedRoute(spec, { digest: pin, isolation, expiresAt });
    const value: Route = {
      execution: { local: { ...spec.local, mounts: [...spec.local.mounts, [binary, '/tools/' + engine]] } },
      observe() {
        exe.validate();
        for (const pin of pins) readTarget(directory, pin);
        return trusted.observe();
      },
    };
    return { pin, value };
  };
  const a = route('implementation'),
    b = route('samples'),
    c = route('integration');
  return {
    pin: hash(JSON.stringify([a.pin, b.pin, c.pin])),
    pins, targets,
    review,
    tests,
    routes: { implementation: a.value, samples: b.value, integration: c.value },
  };
}

function database(path: string) {
  secure(path);
  for (const suffix of ['-journal', '-wal', '-shm'])
    if (lstatSync(path + suffix, { throwIfNoEntry: false })) secure(path + suffix);
  const db = new Database(path, { readwrite: true, create: false, strict: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function programs(team: ReturnType<typeof prepare>, record: z.infer<typeof stored>) {
  const source = JSON.stringify([['project', 'unchanged', 'project']]);
  const program = (role: 'review' | 'tests') => {
    if (record.config.checkers) {
      check(!record.review && !record.tests);
      return detachedProgram(team[role], record.config.checkers[role].publicKey);
    }
    const local = record[role];
    check(local);
    const { publicKey, secretKey } = local;
    check(verifyDetached(record.pin, signDetached(record.pin, secretKey), publicKey));
    return {
      signer: publicKey,
      version: suiteVersion(team[role]),
      implementation: hash(source),
      required: ['project'],
      load: () => source,
    };
  };
  return { review: program('review'), tests: program('tests') };
}

// Inspection and enrollment are explicit operator operations. A missing
// registration or witness can never trigger provisioning on daemon startup.
export function registerTeam(home: string, path: string, manifest: string, approved?: string) {
  const config = registration.parse(JSON.parse(source(manifest)));
  const root = locations(home, path, config.directory);
  check(!lstatSync(root, { throwIfNoEntry: false }) && !lstatSync(path, { throwIfNoEntry: false }));
  const team = prepare(config);
  const approval = hash(JSON.stringify([home, path, team.pin]));
  if (approved === undefined) return approval;
  check(approved === approval);
  mkdirSync(root, { mode: 0o700 });
  mkdirSync(join(root, 'base'), { mode: 0o700 });
  writeFileSync(join(root, 'base', 'project'), team.pin, { mode: 0o600, flag: 'wx' });
  for (const file of team.targets) writeFileSync(join(root, 'base', file.path), file.text, { mode: 0o600, flag: 'wx' });
  writeFileSync(path, '', { mode: 0o600, flag: 'wx' });
  using db = database(path);
  const record = {
    home,
    slot: provisionWitness(db),
    config,
    pin: team.pin,
    ...(config.checkers ? {} : { review: generateSignKeyPair(), tests: generateSignKeyPair() }),
  };
  const evidence = join(root, 'checks.sqlite');
  writeFileSync(evidence, '', { mode: 0o600, flag: 'wx' });
  using archive = database(evidence);
  new CheckArchive(archive, programs(team, record), true);
  db.exec('CREATE TABLE registration(id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)');
  db.run('INSERT INTO registration VALUES(1,?)', [JSON.stringify(record)]);
  return approval;
}

export function localTeamApi(home: string, path: string, connection: ConstructorParameters<typeof SuperApi>[1]) {
  secure(dirname(path), true);
  const registered = secure(path);
  const db = database(path);
  let evidence: Database | undefined;
  try {
    const row = db.query<{ data: string }, []>('SELECT data FROM registration WHERE id=1').get();
    const record = stored.parse(JSON.parse(row!.data));
    check(record.home === home);
    const { config, pin } = record;
    const root = locations(home, path, config.directory);
    secure(root, true);
    const base = join(root, 'base');
    secure(base, true);
    check(source(join(base, 'project')) === pin);
    const team = prepare(config);
    check(team.pin === pin);
    const archivePath = join(root, 'checks.sqlite');
    const archived = secure(archivePath);
    evidence = database(archivePath);
    // SQLite can keep working on an unlinked file. Refuse to dispatch or
    // advance the witness against detached state.
    function attached() {
      for (const [file, original] of [
        [path, registered],
        [archivePath, archived],
      ] as const) {
        const current = secure(file);
        check(current.dev === original.dev && current.ino === original.ino);
      }
    }
    const slot = openWitness(db, record.slot);
    const witness = {
      current() {
        attached();
        return slot.current();
      },
      compareAndSwap(before: string | null, after: string) {
        attached();
        return slot.compareAndSwap(before, after);
      },
    };
    for (const route of Object.values(team.routes)) {
      const observe = route.observe;
      route.observe = () => {
        attached();
        return observe();
      };
    }
    const archive = new CheckArchive(evidence, programs(team, record));
    const suite = (role: 'review' | 'tests') => ({
      program: team[role],
      sign: async (message: string) => signDetached(message, record[role]!.secretKey),
    });
    const candidate = (attempt: string) => join(root, z.uuid().parse(attempt));
    const delivery = (attempt: string) => {
      for (const file of team.pins) {
        readTarget(config.directory, file);
        readTarget(base, file);
      }
      return {
        base,
        candidate: candidate(attempt),
        baseCommit: pin,
        candidateCommit: hash(attempt),
        reviewVersion: archive.methods.review.version,
        testsVersion: archive.methods.tests.version,
      };
    };
    const checks = config.checkers ? {
      archive, delivery, maxMicros: { review: 0, tests: 0 },
      review: detachedChecker('review', config.checkers.review),
      tests: detachedChecker('tests', config.checkers.tests),
    } : suiteChecks(archive, delivery, { review: suite('review'), tests: suite('tests') });
    const allow = (r: { projectId: string; environmentRevision: number; bytes: number }) =>
      r.projectId === config.projectId && r.environmentRevision === config.revision && r.bytes <= 32768;
    const api = developmentApi(
      root,
      connection,
      {
        label: config.label,
        localSource: config.sourceFiles ? { files: team.targets } : team.targets[0],
        routes: team.routes,
        checks,
        allowGoal: allow,
        allowHandoff: allow,
        policy: {
          maxCalls: 1,
          maxTotalCalls: 6,
          maxInput: 32768,
          timeoutMs: 300000,
          maxConcurrent: 2,
          models: [
            {
              id: 'fixed-local',
              version: 'v1',
              tier: 'deep',
              limits: { input: 32768, overhead: 0, output: 0 },
              async run({ body }) {
                const { goal, steps } = JSON.parse(body);
                return { type: 'propose', goal, steps, checks: ['review', 'tests'] };
              },
            },
          ],
        },
        publish(attempt, output) {
          secure(root, true);
          // The integration result supplies bytes only. Paths come from the pinned manifest.
          const texts = config.sourceFiles
            ? z.array(z.string().min(1)).length(team.targets.length).parse(JSON.parse(output))
            : [output];
          if (team.targets.length) {
            check(texts.every(text => !text.includes('\0') && !/[\ud800-\udfff]/u.test(text)));
            check(team.targets.some((file, i) => texts[i] !== file.text));
          }
          const dir = candidate(attempt);
          mkdirSync(dir, { mode: 0o700 });
          writeFileSync(join(dir, 'project'), pin, { flag: 'wx', mode: 0o600 });
          for (const [i, text] of texts.entries()) {
            writeFileSync(join(dir, team.targets[i]?.path ?? 'candidate.txt'), text, { flag: 'wx', mode: 0o600 });
          }
        },
      },
      witness,
    );
    const close = api.close.bind(api);
    let closed = false;
    api.close = () => {
      if (closed) return;
      closed = true;
      try {
        close();
      } finally {
        evidence?.close();
        db.close();
      }
    };
    return api;
  } catch (error) {
    evidence?.close();
    db.close();
    throw error;
  }
}

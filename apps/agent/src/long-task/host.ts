import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { LongTaskSpec } from '@trine/core';
import type { AgentConfig } from '../app/config.ts';
import type { Router } from '../app/router.ts';
import type { AgentState } from '../app/state.ts';
import type { EventEmitter } from '../bridge/emitter.ts';
import type { CodexEngine } from '../engine/codex/engine.ts';
import { goalFrom } from '../engine/codex/goal.ts';
import { isCodexMode, legacyFromMode, type CodexModeId } from '../engine/codex/modes.ts';
import type { SessionManager } from '../bridge/manager.ts';
import type { AgentNode } from '../net/node.ts';
import type { Recipient } from '../net/recipients.ts';
import { LongTasks, type TaskSession } from './service.ts';
import { TaskStore } from './store.ts';
import { runVerification, captureRevision, taskWorkspaceAllowed } from './verifier.ts';

export function pairingOwner(r: Recipient) {
  return createHash('sha256').update(JSON.stringify([r.deviceId, r.pairedAt, r.boxPubKey, r.signPubKey])).digest('hex');
}

/** Only tighten the permission mode when handing the session back. Never
 * restore a previous full/automatic grant over a narrower user selection. */
export function returnMode(initial: CodexModeId, current: CodexModeId): CodexModeId {
  const order: CodexModeId[] = ['read-only', 'workspace-unattended', 'workspace', 'workspace-auto-review', 'full'];
  return order.indexOf(initial) < order.indexOf(current) ? initial : current;
}

/** A new task can open a thread with temporary privileges. An empty existing
 * thread can already have a more restrictive selection, which must survive. */
export function initialMode(saved?: { started?: boolean; engineMode?: string }): CodexModeId {
  const mode = isCodexMode(saved?.engineMode) ? saved.engineMode : 'read-only';
  return saved?.started === false ? returnMode('workspace', mode) : mode;
}

/** Omitting effort on a loaded thread can retain Persistent. Confirm an explicit switch back to default. */
export async function applyTaskEffort(
  session: Pick<TaskSession, 'meta' | 'setEffort' | 'effort'>,
  requested: LongTaskSpec['effort'], defaultEffort: string | undefined,
) {
  if (session.effort !== requested || (!requested && session.meta().effort === 'persistent'))
    await session.setEffort?.(requested);
  if (requested && session.effort !== requested) throw new Error('推理强度回读不一致');
  if (!requested && session.meta().effort === 'persistent' && defaultEffort !== 'persistent')
    throw new Error('无法确认已退出 Persistent，请选择具体推理强度');
}

export function createTasks(deps: {
  config: AgentConfig; node: AgentNode; state: AgentState; codex: CodexEngine;
  router: Router; manager: SessionManager; emitter: EventEmitter; now: () => number;
}) {
  const { config, node, state, codex, router, emitter, now } = deps;
  const verifier = { trineHome: config.home, codexBin: Bun.which(config.codexBin ?? 'codex') ?? undefined };
  return new LongTasks(new TaskStore(join(config.home, 'long-tasks.sqlite'), node.machineId), {
    now,
    initialMode: id => initialMode(state.sessionParams(id)),
    async restoreMode(id, initial) {
      const saved = state.sessionParams(id);
      if (saved?.engine !== 'codex') throw new Error('无法核对会话权限');
      const mode = returnMode(initial, isCodexMode(saved.engineMode) ? saved.engineMode : 'read-only');
      const legacy = legacyFromMode(mode);
      await deps.manager.get(id)?.setPermissionMode(legacy, mode);
      state.updateSession(id, { engineMode: mode, permissionMode: legacy });
      await state.flushSession(id);
    },
    async inspect(threadId) {
      return goalFrom(await codex.call('thread/goal/get', { threadId }), threadId);
    },
    workspaceAllowed: cwd => taskWorkspaceAllowed({ cwd, ...verifier }),
    lockOffline: id => codex.lockOfflineGoal(id),
    settingsMatch(task, appliedEffort) {
      const saved = state.sessionParams(task.sessionId), { spec } = task;
      return saved?.engine === 'codex' && saved.started === true && saved.cwd === task.cwd &&
        saved.model === spec.model && saved.effort === appliedEffort && saved.engineMode === spec.engineMode &&
        saved.permissionMode === legacyFromMode(spec.engineMode) && !state.pendingRewind(task.sessionId);
    },
    schedule: (sid, fn) => router.scheduleTask(sid, fn),
    authorized(owner) {
      if (owner === 'local') return config.taskControl === true;
      // Disabled or unavailable Super Agent must fail closed, including on cold recovery.
      const native = owner.startsWith('native:');
      const pairing = native ? owner.split(':')[1] : owner;
      return node.recipients.list().some(r => pairingOwner(r) === pairing) &&
        (!native || router.nativeAuthorized?.(owner) === true);
    },
    async session(sid) {
      const s = await router.resolveSession(sid);
      if (!s || !('observeGoal' in s) || state.sessionParams(sid)?.engine !== 'codex') return;
      return s as TaskSession;
    },
    async configure(s, spec) {
      await codex.ensureGoalCatalog();
      const engine = codex.summary();
      if (!engine.available || !engine.modes?.some(m => m.id === spec.engineMode))
        throw new Error('Codex 目标或权限不可用');
      if (!engine.models?.length && (spec.model !== 'default' || spec.effort))
        throw new Error('无法读取 Codex 模型目录，请刷新后恢复任务');
      if (spec.model !== 'default' && !engine.models?.some(m => m.id === spec.model))
        throw new Error('模型不在当前目录中');
      if (spec.effort && !codex.effortsOf(spec.model)?.efforts.includes(spec.effort))
        throw new Error('模型不支持此推理强度');
      await s.setPermissionMode(legacyFromMode(spec.engineMode), spec.engineMode);
      await s.setModel(spec.model);
      await applyTaskEffort(s, spec.effort, codex.effortsOf(spec.model)?.defaultEffort);
      if (s.meta().engineMode !== spec.engineMode) throw new Error('权限回读不一致');
      state.updateSession(s.sessionId, {
        model: spec.model, effort: s.effort, started: true, engineMode: spec.engineMode, permissionMode: s.permissionMode,
      });
      await state.flushSession(s.sessionId);
    },
    async quotaReset() {
      const reset = () => {
        const resets = codex.summary().rateLimits?.windows
          .filter(w => w.percent >= 100 && w.resetsAt && w.resetsAt > now()).map(w => w.resetsAt!);
        return resets?.length ? Math.max(...resets) : undefined;
      };
      const cached = reset();
      if (cached) return cached;
      await codex.refreshLimits();
      return reset();
    },
    capture: cwd => captureRevision({ cwd, ...verifier }),
    verify: (t, signal, baseCommit) => runVerification({
      cwd: t.cwd, mode: t.spec.engineMode, checks: t.spec.checks, signal, baseCommit,
      timeoutMs: Math.max(1, Math.min(t.deadline - now(), t.spec.verifySeconds * 1000)), ...verifier,
    }),
    changed: task => emitter.emit({ type: 'longTask.updated', task }, null),
    notice(task, outcome, written) {
      if (!node.online || !node.recipients.size) return false;
      for (const recipient of node.recipients.list()) {
        const key = pairingOwner(recipient);
        if (written.includes(key)) continue;
        const out = emitter.emit({ type: 'longTask.notice', taskId: task.id, outcome,
          revision: task.revision, reason: task.reason }, task.sessionId, { to: recipient.deviceId });
        if (!out.written) return false;
        written.push(key);
      }
      return true;
    },
  });
}

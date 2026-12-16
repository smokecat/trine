/** Codex 真正的权限模式由审批策略、审核者和沙箱三者决定。permissionMode 仅给旧 client 显示。 */
import type { EngineMode, PermissionMode } from '@trine/core';

export type CodexModeId = 'read-only' | 'workspace' | 'workspace-auto-review' | 'workspace-unattended' | 'full';

export const DEFAULT_CODEX_MODE: CodexModeId = 'full';

export const CODEX_MODES: EngineMode[] = [
  { id: 'read-only', label: '只读', description: '不能改文件，越界操作要批准' },
  { id: 'workspace', label: '工作区', description: '可改工作目录，越界操作要你批准' },
  {
    id: 'workspace-auto-review',
    label: '工作区 · 自动审核',
    description: 'Codex 审核可申请的越界操作，可能放行并消耗更多额度，部分请求仍需你决定',
  },
  {
    id: 'workspace-unattended',
    label: '工作区 · 无人值守',
    description: '可在工作区沙箱内写入，不申请越界权限，联网等操作可能失败',
  },
  {
    id: 'full',
    label: '完全访问',
    description: '不再询问，也不受沙箱限制，可以读写这台机器上的任何文件',
    dangerous: true,
    default: true,
  },
];

export function isCodexMode(value: string | undefined): value is CodexModeId {
  return CODEX_MODES.some((m) => m.id === value);
}

export function modeFromLegacy(mode: PermissionMode): CodexModeId {
  if (mode === 'bypassPermissions') return 'full';
  if (mode === 'plan') return 'read-only';
  return 'workspace';
}

export function legacyFromMode(mode: CodexModeId | undefined): PermissionMode {
  if (mode === 'full') return 'bypassPermissions';
  if (mode === 'read-only') return 'plan';
  return 'default';
}

/** 审核者总是显式指定，避免继承机器上的自动审核设置。 */
function approvals(mode: CodexModeId) {
  return {
    approvalPolicy: mode === 'full' || mode === 'workspace-unattended' ? 'never' : 'on-request',
    approvalsReviewer: mode === 'workspace-auto-review' ? 'auto_review' : 'user',
  };
}

export function threadModeParams(mode: CodexModeId): Record<string, unknown> {
  const sandbox = mode === 'read-only' ? 'read-only' : mode === 'full' ? 'danger-full-access' : 'workspace-write';
  return { ...approvals(mode), sandbox };
}

export function turnModeParams(mode: CodexModeId): Record<string, unknown> {
  if (mode === 'read-only') return { ...approvals(mode), sandboxPolicy: { type: 'readOnly', networkAccess: false } };
  if (mode === 'full') return { ...approvals(mode), sandboxPolicy: { type: 'dangerFullAccess' } };
  return {
    ...approvals(mode),
    sandboxPolicy: {
      type: 'workspaceWrite',
      writableRoots: [],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    },
  };
}

/** thread/start、resume 响应或 settings/updated。自定义沙箱不归入标准档位。 */
export function modeFromThreadResponse(response: unknown): CodexModeId | undefined {
  if (typeof response !== 'object' || response === null) return undefined;
  const r = response as { approvalPolicy?: unknown; approvalsReviewer?: unknown; sandbox?: unknown; sandboxPolicy?: unknown };
  const policy = (r.sandbox ?? r.sandboxPolicy) as
    | { type?: unknown; writableRoots?: unknown; networkAccess?: unknown; excludeSlashTmp?: unknown; excludeTmpdirEnvVar?: unknown }
    | undefined;
  const sandbox = policy?.type;
  const reviewer = r.approvalsReviewer;
  const auto = reviewer === 'auto_review' || reviewer === 'guardian_subagent';
  if (reviewer !== undefined && reviewer !== 'user' && !auto) return undefined;
  if (r.approvalPolicy === 'never' && sandbox === 'dangerFullAccess') return 'full';
  if (policy?.networkAccess === true) return undefined;
  if (sandbox === 'workspaceWrite') {
    const roots = policy?.writableRoots;
    if ((roots !== undefined && (!Array.isArray(roots) || roots.length > 0)) ||
        policy?.excludeSlashTmp === true || policy?.excludeTmpdirEnvVar === true) return undefined;
    if (r.approvalPolicy === 'on-request') return auto ? 'workspace-auto-review' : 'workspace';
    if (r.approvalPolicy === 'never') return 'workspace-unattended';
  }
  if (!auto && r.approvalPolicy === 'on-request' && sandbox === 'readOnly') return 'read-only';
  return undefined;
}

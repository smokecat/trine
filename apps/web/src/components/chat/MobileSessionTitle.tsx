import { useRef } from 'react';
import { ChevronDownIcon, Settings2Icon, XIcon } from 'lucide-react';
import { CLAUDE_ENGINE_ID, type EngineSummary, type SessionMeta } from '@trine/core';
import { EngineIcon, EngineName } from '@/components/shell/EngineIcon.tsx';
import { StatusDot } from '@/components/shell/StatusDot.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet.tsx';
import { engineModeLabel, engineTag, hasMultipleEngines } from '@/lib/engine-model.ts';
import type { MachineState } from '@/lib/reducer.ts';

/** 只在手机标题栏挂载，切会话时由 key 重置。详情浮在聊天上方，不改变时间线高度。 */
export function MobileSessionTitle({
  title, machineName, machine, meta, engine, resolvedModel, status, usage, onSettings,
}: {
  title: string;
  machineName: string;
  machine: MachineState | undefined;
  meta: SessionMeta | undefined;
  engine: EngineSummary | undefined;
  resolvedModel: string | undefined;
  status: React.ReactNode;
  usage: React.ReactNode;
  onSettings?: () => void;
}): React.JSX.Element {
  const trigger = useRef<HTMLButtonElement>(null);
  const requestSettings = useRef(false);
  const online = machine?.online;
  const engineId = meta?.engine ?? CLAUDE_ENGINE_ID;
  // 非 Claude 会话的 permissionMode 只是旧版兼容值。缺少 engineMode 时不能据此推断权限。
  const mode = engineId === CLAUDE_ENGINE_ID ? meta?.permissionMode : engineModeLabel(engine, meta?.engineMode);
  const readOnly = meta !== undefined && !onSettings;
  const summary = readOnly ? '仅查看' : mode === 'bypassPermissions' ? 'bypass' : mode ?? '权限未知';
  const showEngine = hasMultipleEngines(machine?.info) && meta !== undefined;

  return (
    <Sheet>
      <SheetTrigger asChild>
        <button
          ref={trigger}
          type="button"
          data-testid="session-details-trigger"
          className="@container hover:bg-surface-2 flex min-h-11 w-full flex-col justify-center gap-0.5 rounded-lg text-left transition-colors focus-visible:-outline-offset-2"
        >
          <span className="flex min-w-0 items-center gap-1 leading-5">
            <span className="truncate">{title}</span>
            <ChevronDownIcon className="text-text-2 size-4 shrink-0" aria-hidden />
            <span className="sr-only">，查看会话详情</span>
            {online === false && <span className="text-text-2 shrink-0 text-[11px] font-medium">离线</span>}
          </span>
          {(status || meta) && (
            <span className="text-text-2 flex min-w-0 items-center gap-1.5 text-[11px] leading-4 font-normal">
              {status}
              {meta && <span className="truncate">{summary}</span>}
              {showEngine && (
                <EngineName
                  engineId={engineId}
                  name={engine ? engineTag(engine) : engineId}
                  className="hidden @min-[14rem]:inline-flex"
                  iconClassName="size-3"
                />
              )}
            </span>
          )}
        </button>
      </SheetTrigger>
      <SheetContent
        side="bottom"
        data-testid="session-details"
        showCloseButton={false}
        className="max-h-[88dvh] gap-0 rounded-t-2xl"
        onCloseAutoFocus={() => {
          // 等详情退出后再开设置，避免叠两张面板。若已换会话或切到桌面则放弃。
          if (!requestSettings.current) return;
          requestSettings.current = false;
          if (trigger.current) onSettings?.();
        }}
      >
        <SheetHeader className="shrink-0 flex-row items-center gap-2 py-2 pr-2">
          <SheetTitle>会话详情</SheetTitle>
          {status}
          <SheetClose asChild>
            <Button variant="ghost" size="icon" className="ml-auto size-11" aria-label="关闭会话详情">
              <XIcon aria-hidden />
            </Button>
          </SheetClose>
        </SheetHeader>
        <div className="min-h-0 overflow-y-auto px-4 pb-5 [overflow-wrap:anywhere]">
          <SheetDescription className="text-text mb-4 text-[15px] font-medium">{title}</SheetDescription>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-3 text-[13px] [&>dt]:text-text-2">
            <dt>机器</dt>
            <dd className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span>{machineName}</span>
              <span className="text-text-2 inline-flex items-center gap-1 text-xs">
                <StatusDot tone={online ? 'on' : 'off'} />
                {online == null ? '连接状态未知' : online ? '在线' : '离线'}
              </span>
            </dd>
            {meta && (
              <>
                <dt>工作目录</dt>
                <dd className="font-mono">{meta.cwd || '默认目录'}</dd>
                <dt>引擎</dt>
                <dd>
                  {showEngine && <EngineIcon engineId={engineId} className="mr-1 inline align-[-2px]" />}
                  {engine?.displayName ?? engineId}{readOnly && '（仅查看）'}
                </dd>
                <dt>模型</dt>
                <dd className="font-mono">
                  {meta.model === '' || meta.model === 'default' ? '默认模型' : meta.model}
                  {resolvedModel && <span className="text-text-2 block text-xs">{resolvedModel}</span>}
                </dd>
                {meta.effort && <><dt>推理强度</dt><dd>{meta.effort}</dd></>}
                <dt>权限模式</dt>
                <dd>{mode ?? '未知'}</dd>
              </>
            )}
          </dl>
          <div className="flex flex-wrap items-center gap-x-4">
            <span className="text-text-2 mt-2 text-[13px] only:hidden">用量</span>
            {usage}
          </div>
          {onSettings && (
            <SheetClose asChild>
              <Button
                variant="outline"
                data-testid="session-meta"
                aria-haspopup="dialog"
                className="mt-4 min-h-11 w-full"
                onClick={() => { requestSettings.current = true; }}
              >
                <Settings2Icon aria-hidden />会话设置
              </Button>
            </SheetClose>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

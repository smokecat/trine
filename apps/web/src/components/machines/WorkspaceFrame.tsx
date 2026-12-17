import { useRef, useState, type ReactNode } from 'react';
import { CalendarClock, Flag, Inbox, ListChecks, PanelLeft, PanelRight, Plus, RefreshCw, Settings2, X } from 'lucide-react';
import { useSidebarResize } from '../shell/sidebar-resize.ts';
import type { SuperSnapshot } from '@/lib/super-agent.ts';
import type { ReadingState } from './SuperNavigation.tsx';
import './workspace.css';

export type Panel = '在途任务' | '任务中心' | '待我处理' | '自动化' | '模型设置' | '任务详情';
export function WorkspaceFrame({
  automatic,
  detailsOnDemand,
  state,
  name,
  width,
  resize,
  back,
  page,
  busy,
  select,
  refresh,
  topics,
  longTasks,
  panel,
  show,
  detail,
  children,
}: {
  automatic: boolean;
  detailsOnDemand?: boolean;
  state: SuperSnapshot;
  name?: string;
  width?: number | null;
  resize(width: number | null): void;
  back?(): void;
  page: ReadingState;
  busy: boolean;
  select(id: string): void;
  refresh(): void;
  topics(before?: number): void;
  longTasks?(): void;
  panel?: Panel;
  show(value?: Panel): void;
  detail: ReactNode;
  children: ReactNode;
}) {
  const [drawer, setDrawer] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [search, setSearch] = useState(page.search ?? '');
  const [dismissed, setDismissed] = useState(!!page.railDismissed);
  const active = state.tasks.filter(t => ['running', 'queued', 'checking', 'verifying'].includes(t.status)).length;
  const auto = automatic && !!active && !dismissed;
  const nav = useRef<HTMLElement>(null);
  const drag = useSidebarResize(nav, {
    onCommit: resize,
    onCollapse: () => setCollapsed(true),
    onReset: () => resize(null),
  });
  const title = state.topics.find((t) => t.id === state.selected)?.title ?? '新对话';
  function choose(id: string) {
    setDrawer(false);
    show();
    select(id);
  }
  function menu(label: Panel, icon: ReactNode) {
    return (
      <button
        disabled={busy}
        onClick={() => {
          setDrawer(false);
          show(label);
        }}
        aria-pressed={panel === label}
      >
        {icon}
        {label}
      </button>
    );
  }
  return (
    <div
      className="sa"
      onKeyDown={(e) => {
        if (e.key === 'Escape') drawer ? setDrawer(false) : show();
      }}
    >
      {drawer && <button className="sa-shade" aria-label="关闭导航" onClick={() => setDrawer(false)} />}
      <aside
        ref={nav}
        className={'sa-nav ' + (drawer ? 'shown ' : '') + (collapsed ? 'fold' : '')}
        style={{ width: drag.dragWidth ?? width ?? 286 }}
      >
        <header>
          <img src="/icon.svg" width="24" alt="" />
          <strong>Trine</strong>
          <span className="text-text-2 flex-1 truncate text-xs">{name}</span>
          <button
            aria-label="收起导航"
            onClick={() => {
              setDrawer(false);
              setCollapsed(true);
            }}
          >
            <PanelLeft />
          </button>
        </header>
        <div className="sa-switch">
          <button onClick={back}>会话</button>
          <strong>Super Agent</strong>
        </div>
        <button className="sa-new" disabled={busy} onClick={() => choose('')}>
          <Plus />
          新对话
        </button>
        {menu('待我处理', <Inbox />)}
        {menu('任务中心', <ListChecks />)}
        {longTasks && (
          <button disabled={busy} onClick={() => { setDrawer(false); show(); longTasks(); }}>
            <Flag />长时任务
          </button>
        )}
        {(state.briefing || state.watches) && menu('自动化', <CalendarClock />)}
        {state.modelPolicy && menu('模型设置', <Settings2 />)}
        <input
          type="search"
          placeholder="搜索最近话题"
          aria-label="搜索最近话题"
          value={search}
          onChange={(e) => {
            page.search = e.target.value;
            setSearch(page.search);
          }}
        />
        <div className="min-h-0 flex-1 overflow-y-auto">
          {state.topics
            .filter((t) => (t.short + ' ' + t.title).toLowerCase().includes(search.trim().toLowerCase()))
            .map((t) => (
              <button key={t.id} aria-pressed={t.id === state.selected} disabled={busy} onClick={() => choose(t.id)}>
                <span className="truncate">{t.title}</span>
                <small>{t.short}</small>
                {page.drafts[t.id] && <small>草稿</small>}
              </button>
            ))}
          {state.history?.moreTopics && <button disabled={busy} onClick={() => topics(state.history?.moreTopics)}>更早话题</button>}
          {state.history?.position.topicBefore && <button disabled={busy} onClick={() => topics()}>最近话题</button>}
        </div>
        <div className="sa-drag" {...drag.handleProps} />
      </aside>
      <main>
        <header>
          <button
            className={collapsed ? '' : 'sa-mobile'}
            aria-label="打开导航"
            onClick={() => {
              setCollapsed(false);
              setDrawer(window.innerWidth < 900);
            }}
          >
            <PanelLeft />
          </button>
          <strong className="flex-1 truncate">{title}</strong>
          <button disabled={busy} aria-label="刷新" onClick={refresh}>
            <span className="sr-only">刷新</span>
            <RefreshCw className={busy ? 'animate-spin' : ''} />
          </button>
          {(!!active || state.history?.position.activeBefore !== undefined) && (
            <button aria-label="打开在途任务" onClick={() => { setDismissed(page.railDismissed = false); show('在途任务'); }}>
              在途 {active}{state.history?.moreActive ? '+' : ''}
            </button>
          )}
          <button disabled={busy} aria-label="打开任务中心" onClick={() => show('任务中心')}>
            <PanelRight />
          </button>
        </header>
        {children}
      </main>
      {panel && <button className="sa-cover" aria-label="返回对话" onClick={() => show()} />}
      {(!detailsOnDemand || panel) && <section className={'sa-detail ' + (panel ? 'shown' : auto || !automatic ? '' : 'hidden-rail')}>
        <header>
          <strong className="flex-1">{panel ?? (automatic ? '在途任务' : '关联任务')}</strong>
          {(panel || auto) && (
            <button aria-label="关闭详情" onClick={() => {
              if (!panel || panel === '在途任务') setDismissed(page.railDismissed = true);
              show();
            }}>
              <X />
            </button>
          )}
        </header>
        <div className="space-y-3 overflow-y-auto p-4 text-sm [overflow-wrap:anywhere]" key={panel}>
          {detail}
        </div>
      </section>}
    </div>
  );
}

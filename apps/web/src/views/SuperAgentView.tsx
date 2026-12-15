import { useLocation, useNavigate, useParams } from 'react-router';
import { useClient, useTrine } from '@/app/runtime.ts';
import { AppHead } from '@/components/shell/AppHead.tsx';
import { Workspace } from '@/components/machines/Workspace.tsx';

export function SuperAgentView() {
  const { machineId = '' } = useParams();
  const client = useClient();
  const machine = useTrine(s => s.machines[machineId]);
  const connected = useTrine(s => s.connection.status === 'open');
  const capability = machine?.info?.superAgent;
  const navigate = useNavigate();
  const from = useLocation().state?.from;
  const sessions = typeof from === 'string' && /^\/s\/[^/]+\/[^/]+$/.test(from) ? from : '/';
  const width = useTrine(s => s.prefs.sidebarWidth);
  if (client && machine && capability?.version === 1 && capability.enabled) {
    return <Workspace key={machineId} client={client} machineId={machineId} enabled online={connected && !!machine.online}
      standalone name={machine.name} width={width} back={() => navigate(sessions, { replace: true })} />;
  }
  return <>
    <AppHead title="Super Agent" meta={machine?.name} back="/" backLabel="返回会话" backOnDesktop />
    <p className="text-text-2 p-4 text-sm">当前机器未启用 Super Agent。</p>
  </>;
}

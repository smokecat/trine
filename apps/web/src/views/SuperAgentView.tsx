import { useParams } from 'react-router';
import { useClient, useTrine } from '@/app/runtime.ts';
import { AppHead } from '@/components/shell/AppHead.tsx';
import { Workspace } from '@/components/machines/SuperAgentSection.tsx';

export function SuperAgentView() {
  const { machineId = '' } = useParams();
  const client = useClient();
  const machine = useTrine(s => s.machines[machineId]);
  const connected = useTrine(s => s.connection.status === 'open');
  const capability = machine?.info?.superAgent;
  return <>
    <AppHead title="Super Agent" meta={machine?.name} back="/" backLabel="返回会话" backOnDesktop />
    <div className="mx-auto flex min-h-0 w-full max-w-(--chat-max) flex-1 flex-col gap-3 overflow-y-auto p-4 [&>*]:shrink-0">
      {client && machine && capability?.version === 1 && capability.enabled
        ? <Workspace key={machineId} client={client} machineId={machineId} enabled online={connected && !!machine.online} standalone />
        : <p className="text-text-2 text-sm">当前机器未启用 Super Agent。</p>}
    </div>
  </>;
}

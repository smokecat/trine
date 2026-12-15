import type { MachineInfo } from '@trine/core';
import type { SubscriptionHost } from './subscriptions.ts';
import type { SuperApi } from './api.ts';
import { localTeamApi } from './local-team.ts';
import { pilotApi } from './pilot.ts';

export function superAgentFactory(home: string, env: NodeJS.ProcessEnv, host?: SubscriptionHost) {
  const { TRINE_SUPER_TEAM: team, TRINE_SUPER_PILOT: pilot, TRINE_SUPER_SUBSCRIPTIONS: subscriptions } = env;
  if (!team && !pilot && !subscriptions) return;
  return (connection: ConstructorParameters<typeof SuperApi>[1], usage?: () => Pick<MachineInfo, 'engines' | 'rateLimits'>) => {
    if ([team, pilot, subscriptions].filter(Boolean).length !== 1) throw Error('Conflicting Super Agent registrations');
    return team ? localTeamApi(home, team, connection) : pilotApi(home, (subscriptions || pilot)!, connection, !!subscriptions, host, usage);
  };
}

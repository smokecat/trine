import type { UsageSnapshot } from './native-subscriptions.ts';
import { parseEngines } from '../app/config.ts';
import type { SubscriptionHost } from './subscriptions.ts';
import type { SuperApi } from './api.ts';
import { localTeamApi } from './local-team.ts';
import { pilotApi } from './pilot.ts';

export function superAgentFactory(home: string, env: NodeJS.ProcessEnv, host?: SubscriptionHost) {
  const { TRINE_SUPER_TEAM: team, TRINE_SUPER_PILOT: pilot, TRINE_SUPER_SUBSCRIPTIONS: subscriptions } = env;
  if (!team && !pilot && !subscriptions) return;
  return (connection: ConstructorParameters<typeof SuperApi>[1], usage?: () => UsageSnapshot) => {
    if ([team, pilot, subscriptions].filter(Boolean).length !== 1) throw Error('Conflicting Super Agent registrations');
    if (subscriptions && !host && !['claude', 'codex', 'gemini'].every(p => parseEngines(env.TRINE_ENGINES).includes(p)))
      throw Error('Subscription engines disabled');
    return team ? localTeamApi(home, team, connection) : pilotApi(home, (subscriptions || pilot)!, connection, !!subscriptions, host, usage);
  };
}

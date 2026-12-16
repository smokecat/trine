import type { UsageSnapshot } from './native-subscriptions.ts';
import { parseEngines } from '../app/config.ts';
import type { SubscriptionHost } from './subscriptions.ts';
import { SuperStore } from './store.ts';
import { SuperApi } from './api.ts';
import { localTeamApi } from './local-team.ts';
import { pilotApi } from './pilot.ts';

class NotesApi extends SuperApi {
  override readonly notesOnly = true;
}

export function superAgentFactory(home: string, env: NodeJS.ProcessEnv, host?: SubscriptionHost) {
  const { TRINE_SUPER_TEAM: team, TRINE_SUPER_PILOT: pilot, TRINE_SUPER_SUBSCRIPTIONS: subscriptions } = env;

  return (connection: ConstructorParameters<typeof SuperApi>[1], usage?: () => UsageSnapshot) => {
    if (!team && !pilot && !subscriptions) {
      // Never open the registered store as an unrestricted paired workspace.
      const store = new SuperStore(home, Date.now, new Map(), new Map(), undefined, undefined, undefined, 'notes');
      return new NotesApi(store, connection);
    }
    if ([team, pilot, subscriptions].filter(Boolean).length !== 1) throw Error('Conflicting Super Agent registrations');
    if (subscriptions && !host && !['claude', 'codex', 'gemini'].every(p => parseEngines(env.TRINE_ENGINES).includes(p)))
      throw Error('Subscription engines disabled');
    return team ? localTeamApi(home, team, connection) : pilotApi(home, (subscriptions || pilot)!, connection, !!subscriptions, host, usage, env.TRINE_SUPER_RESOURCES);
  };
}

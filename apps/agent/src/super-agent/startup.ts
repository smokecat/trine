import type { SuperApi } from './api.ts';
import { localTeamApi } from './local-team.ts';
import { pilotApi } from './pilot.ts';

export function superAgentFactory(home: string, env: NodeJS.ProcessEnv) {
  const { TRINE_SUPER_TEAM: team, TRINE_SUPER_PILOT: pilot } = env;
  if (!team && !pilot) return;
  return (connection: ConstructorParameters<typeof SuperApi>[1]) => {
    if (team && pilot) throw Error('Conflicting Super Agent registrations');
    return team ? localTeamApi(home, team, connection) : pilotApi(home, pilot!, connection);
  };
}

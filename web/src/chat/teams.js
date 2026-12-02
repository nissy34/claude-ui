// /teams: follow a chat in Microsoft Teams (through the Teams bridge). Handled by the web UI, never
// sent to Claude, in every chat, project thread and the project chat. `/teams off` stops it.
import { api } from '../api.js';

export const TEAMS_COMMAND = { name: 'teams', description: 'Follow this chat in Teams: its results go to its Teams thread (/teams off stops)', argumentHint: '[off]' };

/** Whether the chat's CLI has a command of this name of its own (then ours goes by claude-ui:name). */
export const ownCommand = (meta, name) => (meta.commands || []).includes(name) || (meta.commandInfo || []).some((c) => c.name === name);

/**
 * true for "/teams" or "/teams on", false for "/teams off", null for anything else. When the chat has
 * a /teams of its own, only "/claude-ui:teams" is ours.
 */
export function teamsCommand(text, own = false) {
  const re = own ? /^\/claude-ui:teams(?:\s+(on|off|stop|start))?\s*$/i : /^\/(?:claude-ui:)?teams(?:\s+(on|off|stop|start))?\s*$/i;
  const m = re.exec(String(text || '').trim());
  if (!m) return null;
  return !/^(off|stop)$/i.test(m[1] || '');
}

/** Follow (or stop following) a chat; for the project chat, pass its coordinator's session id. */
export const followSession = (id, on) => api(`/api/sessions/${id}/teams`, { method: 'POST', body: { on } });

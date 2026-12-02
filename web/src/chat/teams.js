// /teams: follow a chat in Microsoft Teams (through the Teams bridge). Handled by the web UI, never
// sent to Claude, in every chat, project thread and the project chat. `/teams off` stops it.
import { api } from '../api.js';

export const TEAMS_COMMAND = { name: 'teams', description: 'Follow this chat in Teams: its results go to its Teams thread (/teams off stops). /teams update every 15m: a status update on a timer', argumentHint: '[off | update every 15m | update off]' };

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

/**
 * "/teams update every 15m", "/teams update 1h", "/teams update" (15 min) -> minutes; "/teams update
 * off" -> 0; anything else -> null. Periodic status updates in the chat's Teams thread.
 */
export function teamsUpdateCommand(text, own = false) {
  const re = own ? /^\/claude-ui:teams\s+updates?\b(.*)$/i : /^\/(?:claude-ui:)?teams\s+updates?\b(.*)$/i;
  const m = re.exec(String(text || '').trim());
  if (!m) return null;
  const rest = m[1].trim();
  if (/^(off|stop|none|0)$/i.test(rest)) return 0;
  const n = parseMinutes(rest);
  return n == null ? (rest ? null : 15) : n;
}

/** "15", "15m", "1h", "1h30m", "every 30 minutes" -> whole minutes; null when there is no number. */
export function parseMinutes(text) {
  const parts = [...String(text || '').matchAll(/(\d+(?:\.\d+)?)\s*(h|hr|hrs|hours?|m|min|mins|minutes?)?/gi)];
  if (!parts.length) return null;
  return Math.round(parts.reduce((n, p) => n + Number(p[1]) * (/^h/i.test(p[2] || '') ? 60 : 1), 0));
}

/** Ask how often (the ⋯ menus); null when cancelled. */
export async function askUpdateEvery(promptDialog) {
  const v = await promptDialog('Teams status update every how many minutes?', '15', { ok: 'Start', hint: "What's running and what isn't, in its Teams thread. 5 minutes or more." });
  if (v == null || !String(v).trim()) return null;
  const n = parseMinutes(v);
  if (!n) throw new Error(`"${v}" isn't a number of minutes. Try 15, 30m or 1h.`);
  return n;
}

export const updatesSession = (id, every) => api(`/api/sessions/${id}/teams-updates`, { method: 'POST', body: { every } });
export const updatesProject = (id, every) => api(`/api/cprojects/${id}/teams-updates`, { method: 'POST', body: { every } });

// "Ask about this chat": opens a read-only helper chat that can read claude-ui's code, the server
// log and this chat's own history and state, to explain why something didn't work as expected
// (server/diagnose.js). Used from a chat's ⋯ menu, the /why command and a project thread's ⋯ menu.
import { api } from '../api.js';
import { promptDialog } from '../ui/dialogs.jsx';

export const whyHint = (what = 'this chat') => `A separate helper chat looks into it. It can read claude-ui's code, the server log and ${what}'s history and state, and it changes nothing.`;

/** Ask the question (asking for one first when it is empty). Resolves the helper session, or null. */
export async function askWhy(sessionId, question, { title = 'Ask about this chat', what = 'this chat' } = {}) {
  let q = (question || '').trim();
  if (!q) {
    q = (await promptDialog(title, '', { ok: 'Ask', multiline: true, hint: whyHint(what), placeholder: "What didn't work as expected? e.g. Why did it stop without answering?" }))?.trim();
    if (!q) return null;
  }
  const r = await api(`/api/sessions/${sessionId}/diagnose`, { method: 'POST', body: { question: q } });
  return r.session;
}

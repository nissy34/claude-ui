// Whether the user is around, and their local time, for Projects wakes. claude.ai project sessions
// get a line like this on every wake ("the user last wrote 12 min ago, you have sent 2 replies since")
// and size their replies by it; ours had only UTC timestamps.

/** A time zone name the runtime knows (e.g. "Asia/Jerusalem"), or null. */
export function validTimeZone(tz) {
  const s = String(tz || '').trim();
  if (!s || s.length > 64) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: s });
    return s;
  } catch {
    return null;
  }
}

/** "Tue 2026-12-08 02:56 (Asia/Jerusalem)", or "2026-12-08 00:56 UTC" without a known zone. */
export function localTime(ts, tz) {
  const d = new Date(ts);
  const zone = validTimeZone(tz);
  if (!zone) return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(d)
      .map((p) => [p.type, p.value])
  );
  return `${parts.weekday} ${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} (${zone})`;
}

const ago = (ms) => {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 1) return 'just now';
  if (m < 90) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
};

/** Away: no visible, used UI tab for this long. */
export const AWAY_MS = 30 * 60_000;
/** A UI tab reports in every 30 s while visible and used; older than this, nobody is watching. */
export const WATCH_MS = 2 * 60_000;

/**
 * The presence block of a wake. role: 'coordinator' or 'thread'. viewing: 'project', 'thread' (this
 * thread), or null. lastSeen: the last time a visible UI tab reported in (0 = never since start).
 */
export function presenceText({ now = Date.now(), role, lastUserAt, postsSince = 0, viewing = null, lastSeen = 0, tz = null }) {
  const lines = [];
  const where = role === 'thread' ? ' (to you)' : ' (in the project chat)';
  lines.push(lastUserAt ? `The user last wrote${where} ${ago(now - lastUserAt)}. You have posted ${postsSince} time${postsSince === 1 ? '' : 's'} since.` : `The user has not written${where} yet. You have posted ${postsSince} time${postsSince === 1 ? '' : 's'}.`);
  const away = !lastSeen || now - lastSeen >= AWAY_MS;
  if (viewing === 'thread') lines.push('They have this thread open right now.');
  else if (viewing === 'project') lines.push('They have this project open right now.');
  else if (lastSeen && now - lastSeen < WATCH_MS) lines.push('They are using the app right now (not this project).');
  else if (lastSeen) lines.push(`They were last active in the app ${ago(now - lastSeen)}.`);
  lines.push(`Their local time: ${localTime(now, tz)}. Give times to the user in their local time.`);
  if (away) lines.push('They are away: keep any post under 80 words, lead with the outcome or the ask.');
  if (postsSince >= 2) lines.push('You already posted twice since they last wrote: post again only with a result, a blocker or a question for them.');
  return lines.join('\n');
}

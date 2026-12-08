// Recurring work in a project (claude.ai create_trigger): a schedule wakes the coordinator with a
// prompt, as if the user had just asked. Times are in the user's time zone (from the UI's presence
// pings), not the server's.
import { cronFor, parseCron } from './schedules.js';
import { validTimeZone } from './cproject-presence.js';

export const SCHEDULE_PRESETS = ['once', 'hourly', 'daily', 'weekdays', 'weekly', 'custom'];

const formatters = new Map();
/** Minute, hour, day, month and weekday of a time in a zone (the server's own when none). */
function partsIn(ts, tz) {
  const d = new Date(ts);
  if (!tz) return { min: d.getMinutes(), hour: d.getHours(), dom: d.getDate(), mon: d.getMonth() + 1, dow: d.getDay() };
  let f = formatters.get(tz);
  if (!f) formatters.set(tz, (f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', minute: 'numeric', hour: 'numeric', day: 'numeric', month: 'numeric', weekday: 'short' })));
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  return { min: +p.minute, hour: +p.hour % 24, dom: +p.day, mon: +p.month, dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) };
}

function dayMatches(c, x) {
  if (!c.mon.has(x.mon)) return false;
  const domOk = c.dom.has(x.dom);
  const dowOk = c.dow.has(x.dow);
  if (c.domAny && c.dowAny) return true;
  if (c.domAny) return dowOk;
  if (c.dowAny) return domOk;
  return domOk || dowOk;
}

/** The next run strictly after `from` (ms) in zone tz, or null (a spent "once", a bad schedule). */
export function nextScheduleRun(sch, from = Date.now(), tz = null) {
  if (!sch || sch.enabled === false) return null;
  if (sch.preset === 'once') return sch.runAt && sch.runAt > from ? sch.runAt : null;
  const expr = cronFor(sch);
  if (!expr) return null;
  const c = parseCron(expr);
  const zone = validTimeZone(tz);
  let t = Math.floor(from / 60_000) * 60_000 + 60_000;
  const end = from + 366 * 86_400_000;
  // Skip a whole day when the day doesn't match, a whole hour when the hour doesn't: a year is a few
  // thousand steps, not half a million (an impossible date such as Feb 30 gives null quickly).
  while (t <= end) {
    const x = partsIn(t, zone);
    if (!dayMatches(c, x)) t += ((23 - x.hour) * 60 + (60 - x.min)) * 60_000;
    else if (!c.hour.has(x.hour)) t += (60 - x.min) * 60_000;
    else if (!c.min.has(x.min)) t += 60_000;
    else return t;
  }
  return null;
}

/** A schedule from the coordinator's tool input, checked. Throws on a bad one. */
export function cleanSchedule(a = {}, now = Date.now()) {
  const prompt = String(a.prompt || '').trim();
  if (!prompt) throw new Error('prompt is required: what to do each time, as the user would ask it');
  const preset = SCHEDULE_PRESETS.includes(a.preset) ? a.preset : a.cron ? 'custom' : a.at ? 'once' : null;
  if (!preset) throw new Error(`preset is one of ${SCHEDULE_PRESETS.join(', ')}`);
  // HH:MM; for hourly also ":MM" or "MM". A bad time is an error, not a silent 09:00.
  let time = '09:00';
  if (a.time != null && String(a.time).trim() !== '') {
    const raw = String(a.time).trim();
    const m = /^(\d{1,2}):(\d{2})$/.exec(raw) || (preset === 'hourly' ? /^:?()(\d{1,2})$/.exec(raw) : null);
    const h = m && m[1] !== '' ? Number(m[1]) : 0;
    const mi = m ? Number(m[2]) : NaN;
    if (!m || h > 23 || !(mi >= 0 && mi <= 59)) throw new Error(`Bad time "${raw}": use HH:MM${preset === 'hourly' ? ' or :MM' : ''}`);
    time = `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
  }
  const sch = { prompt: prompt.slice(0, 4000), preset, time, enabled: true };
  if (preset === 'weekly') sch.weekday = Number.isInteger(a.weekday) && a.weekday >= 0 && a.weekday <= 6 ? a.weekday : 1;
  if (preset === 'custom') {
    parseCron(a.cron); // throws on a bad expression
    sch.cron = String(a.cron).trim();
  }
  if (preset === 'once') {
    const at = Date.parse(a.at || '');
    if (!Number.isFinite(at) || at <= now) throw new Error('at is required for once: an ISO time in the future');
    sch.runAt = at;
  }
  if (a.title) sch.title = String(a.title).slice(0, 80);
  return sch;
}

/** "daily at 09:00", "weekdays at 08:30", "Mondays at 10:00", "hourly at :15", the cron, or the date. */
export function describeSchedule(sch) {
  const days = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];
  switch (sch.preset) {
    case 'hourly':
      return `hourly at :${sch.time.slice(3)}`;
    case 'daily':
      return `daily at ${sch.time}`;
    case 'weekdays':
      return `weekdays at ${sch.time}`;
    case 'weekly':
      return `${days[sch.weekday ?? 1]} at ${sch.time}`;
    case 'custom':
      return `cron ${sch.cron}`;
    case 'once':
      return `once, ${new Date(sch.runAt).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
    default:
      return sch.preset;
  }
}

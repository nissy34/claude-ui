// Recurring work in a project (claude.ai create_trigger): a schedule wakes the coordinator with a
// prompt, as if the user had just asked. Times are in the user's time zone (from the UI's presence
// pings), not the server's.
import { cronFor, parseCron } from './schedules.js';
import { validTimeZone } from './cproject-presence.js';

export const SCHEDULE_PRESETS = ['once', 'hourly', 'daily', 'weekdays', 'weekly', 'custom'];

/** Minute, hour, day, month and weekday of a time in a zone (the server's own when none). */
function partsIn(ts, tz) {
  const d = new Date(ts);
  if (!tz) return { min: d.getMinutes(), hour: d.getHours(), dom: d.getDate(), mon: d.getMonth() + 1, dow: d.getDay() };
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', minute: 'numeric', hour: 'numeric', day: 'numeric', month: 'numeric', weekday: 'short' })
      .formatToParts(d)
      .map((x) => [x.type, x.value])
  );
  return { min: +p.minute, hour: +p.hour % 24, dom: +p.day, mon: +p.month, dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) };
}

function matches(c, x) {
  if (!c.min.has(x.min) || !c.hour.has(x.hour) || !c.mon.has(x.mon)) return false;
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
  // Up to a year of minutes; hourly to weekly schedules match within a week.
  for (let i = 0; i < 60 * 24 * 366; i++, t += 60_000) if (matches(c, partsIn(t, zone))) return t;
  return null;
}

/** A schedule from the coordinator's tool input, checked. Throws on a bad one. */
export function cleanSchedule(a = {}, now = Date.now()) {
  const prompt = String(a.prompt || '').trim();
  if (!prompt) throw new Error('prompt is required: what to do each time, as the user would ask it');
  const preset = SCHEDULE_PRESETS.includes(a.preset) ? a.preset : a.cron ? 'custom' : a.at ? 'once' : null;
  if (!preset) throw new Error(`preset is one of ${SCHEDULE_PRESETS.join(', ')}`);
  const time = a.time && /^\d{1,2}:\d{2}$/.test(String(a.time)) ? String(a.time).padStart(5, '0') : '09:00';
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

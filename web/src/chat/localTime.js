// The CLI writes usage-limit resets in the server's timezone, e.g. "resets 12:10pm (UTC)" or
// "resets Dec 9, 4pm (Etc/UTC)". The server usually runs in UTC, so rewrite those times in the
// browser's timezone: "resets 2:10pm". Text that doesn't parse is left as it is.

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
// resets [Mon D, [YYYY, ]]H[:MM]am|pm (Zone)
const RE = /\bresets ((?:([A-Z][a-z]{2}) (\d{1,2}), (?:(\d{4}), )?)?(\d{1,2})(?::(\d{2}))?\s?([ap]m)) \(([A-Za-z0-9_+\-/]+)\)/gi;

function browserZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    return '';
  }
}

/** Minutes the zone is ahead of UTC at instant ms (NaN if the zone is unknown). */
function zoneOffset(ms, zone) {
  try {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })
        .formatToParts(new Date(ms))
        .map((x) => [x.type, Number(x.value)]),
    );
    return (Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute) - Math.floor(ms / 60000) * 60000) / 60000;
  } catch {
    return NaN;
  }
}

/** The instant whose wall-clock time in zone is the given one. */
function fromZone(y, mo, d, h, mi, zone) {
  const wall = Date.UTC(y, mo, d, h, mi);
  let ms = wall - zoneOffset(wall, zone) * 60000;
  ms = wall - zoneOffset(ms, zone) * 60000; // second pass settles DST edges
  return ms;
}

/** Parts of instant ms as seen in zone. */
function partsIn(ms, zone) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric' })
      .formatToParts(new Date(ms))
      .map((x) => [x.type, Number(x.value)]),
  );
  return { y: p.year, mo: p.month - 1, d: p.day };
}

/** Same shape the CLI uses: "2:10pm", "2pm", "Dec 9, 4pm". */
function fmt(ms, withDate, now) {
  const d = new Date(ms);
  const opts = { hour: 'numeric', minute: d.getMinutes() ? '2-digit' : undefined, hour12: true };
  const time = d.toLocaleTimeString('en-US', opts).replace(/\s?([AP]M)/i, (_, x) => x.toLowerCase());
  if (!withDate) return time;
  const date = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: d.getFullYear() !== new Date(now).getFullYear() ? 'numeric' : undefined });
  return `${date}, ${time}`;
}

/**
 * Rewrite "resets <time> (<zone>)" in text to the browser's timezone. now (ms) is the reference for
 * the zone offsets and the year; tests pass it, the UI uses the clock.
 */
export function localizeResets(text, now = Date.now()) {
  if (typeof text !== 'string' || !text.includes('resets ') || !browserZone()) return text;
  return text.replace(RE, (all, _w, mon, day, year, hh, mm, ap, zone) => {
    if (zoneOffset(now, zone) !== zoneOffset(now, zone)) return all; // unknown zone
    const h = (Number(hh) % 12) + (ap.toLowerCase() === 'pm' ? 12 : 0);
    const mi = Number(mm || 0);
    let ms;
    if (mon) {
      const mo = MONTHS.indexOf(mon.toLowerCase());
      if (mo < 0) return all;
      const y = year ? Number(year) : partsIn(now, zone).y;
      ms = fromZone(y, mo, Number(day), h, mi, zone);
      if (!year && ms < now - 864e5 * 180) ms = fromZone(y + 1, mo, Number(day), h, mi, zone); // "Jan 2" seen in December
    } else {
      const t = partsIn(now, zone);
      ms = fromZone(t.y, t.mo, t.d, h, mi, zone);
      if (ms < now - 30 * 60000) ms = fromZone(t.y, t.mo, t.d + 1, h, mi, zone);
    }
    if (!Number.isFinite(ms)) return all;
    // A bare time stays bare: the CLI prints one only for a reset within a day, so "2:10pm" reads right.
    return `resets ${fmt(ms, !!mon, now)}`;
  });
}

// Minimal, dependency-free iCal reader for OTA calendar exports
// (Airbnb / VRBO / Booking.com). Read-only: we only need booked ranges.

// Unfold folded lines (iCal wraps long lines with CRLF + space/tab).
function unfold(text) {
  return text.replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '');
}

// "20260710" or "20260710T150000Z" -> "2026-07-10"
function toDate(val) {
  const m = String(val).match(/(\d{4})(\d{2})(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

// Parse VEVENTs into { start, end } booked ranges (end = checkout, exclusive).
export function parseICal(text) {
  const events = [];
  const blocks = unfold(text).split('BEGIN:VEVENT').slice(1);
  for (const b of blocks) {
    const ev = b.split('END:VEVENT')[0];
    const ds = ev.match(/DTSTART[^:\n]*:\s*([0-9TZ]+)/);
    const de = ev.match(/DTEND[^:\n]*:\s*([0-9TZ]+)/);
    if (!ds) continue;
    const start = toDate(ds[1]);
    const end = de ? toDate(de[1]) : start;
    if (start && end) events.push({ start, end });
  }
  return events;
}

const dayMs = 86400000;
const d = s => new Date(s + 'T00:00:00Z').getTime();
const daysBetween = (a, b) => Math.round((d(b) - d(a)) / dayMs);

// Union several calendars and derive the cadence signals we care about.
// Dedupes cross-platform duplicates (same start+end) but keeps distinct
// consecutive bookings (that's exactly a back-to-back).
export function analyze(allEvents, todayStr) {
  const today = todayStr || new Date().toISOString().split('T')[0];

  // dedupe exact duplicates (same booking synced across platforms)
  const seen = new Set();
  let ev = [];
  for (const e of allEvents) {
    const k = e.start + '_' + e.end;
    if (seen.has(k)) continue;
    seen.add(k);
    ev.push(e);
  }
  ev.sort((a, b) => d(a.start) - d(b.start));

  const backToBacks = []; // checkout and next check-in same day — no gap to deliver
  const gaps = [];        // vacant windows — good delivery drop windows
  for (let i = 0; i < ev.length - 1; i++) {
    const gap = daysBetween(ev[i].end, ev[i + 1].start);
    if (gap <= 0) backToBacks.push({ turn_date: ev[i].end, next_in: ev[i + 1].start });
    else gaps.push({ from: ev[i].end, to: ev[i + 1].start, nights: gap });
  }

  // turns = checkouts; velocity over trailing/upcoming 90 days
  const turns = ev.map(e => e.end);
  const inWindow = (dateStr, lo, hi) => d(dateStr) >= d(lo) && d(dateStr) <= d(hi);
  const minus90 = new Date(d(today) - 90 * dayMs).toISOString().split('T')[0];
  const plus90 = new Date(d(today) + 90 * dayMs).toISOString().split('T')[0];
  const turnsTrailing90 = turns.filter(t => inWindow(t, minus90, today)).length;
  const turnsNext90 = turns.filter(t => inWindow(t, today, plus90)).length;

  const upcoming = ev.filter(e => d(e.end) >= d(today))
    .map(e => ({ in: e.start, out: e.end, nights: daysBetween(e.start, e.end) }));
  const upcomingBackToBacks = backToBacks.filter(b => d(b.turn_date) >= d(today));
  const upcomingGaps = gaps.filter(g => d(g.to) >= d(today));

  return {
    bookings: ev.length,
    turnsTrailing90,
    turnsNext90,
    upcoming,
    backToBacks: upcomingBackToBacks,
    gaps: upcomingGaps
  };
}

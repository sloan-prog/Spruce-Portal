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

// Parse VEVENTs into booked ranges. We also keep SUMMARY / UID and whether the
// event carries a reservation URL, because those are how (some) platforms let us
// tell a real guest booking apart from a date the owner just blocked out.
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
    if (!start || !end) continue;
    const sm = ev.match(/SUMMARY[^:\n]*:\s*(.*)/);
    const um = ev.match(/UID[^:\n]*:\s*(.*)/);
    const summary = sm ? sm[1].trim() : '';
    const uid = um ? um[1].trim() : '';
    // Airbnb real bookings embed a "Reservation URL: https://…/reservations/…"
    const hasResUrl = /https?:\/\/\S*reservation/i.test(ev) || /reservation\s*url/i.test(ev);
    events.push({ start, end, summary, uid, hasResUrl });
  }
  return events;
}

const dayMs = 86400000;
const d = s => new Date(s + 'T00:00:00Z').getTime();
const daysBetween = (a, b) => Math.round((d(b) - d(a)) / dayMs);

// Nothing legit at a high-end STR runs past two weeks — longer busy ranges are
// owner blocks / off-market holds, not guest turns.
const MAX_STAY_NIGHTS = 14;

// Decide stay vs block. Duration is the platform-agnostic backstop (always works,
// even for Booking.com's useless labels). SUMMARY/res-URL catch short owner blocks
// where the platform is explicit (Airbnb/VRBO), without nuking real bookings:
// a clearly "Reserved" range is never reclassified as a block on label alone.
function classifyEvent(e, maxStayNights) {
  const nights = daysBetween(e.start, e.end);
  const s = (e.summary || '').toLowerCase();
  const reserved = /reserv/.test(s) || e.hasResUrl;
  const strongBlock = /(\bblocked?\b|owner|maintenance|\bhold\b|personal|not for rent|do not)/.test(s);

  if (nights > maxStayNights)
    return { kind: 'block', nights, reason: nights + ' nights (over ' + maxStayNights + '-night cap)' };
  if (strongBlock && !reserved)
    return { kind: 'block', nights, reason: 'labeled "' + (e.summary || 'unavailable') + '"' };
  return { kind: 'stay', nights, reason: '' };
}

// Union several calendars and derive the cadence signals we care about.
// Dedupes cross-platform duplicates (same start+end), classifies each range as a
// real stay or an owner block, and computes turns/back-to-backs/gaps from the
// REAL STAYS ONLY — so a 2-year block can't manufacture a phantom turn.
export function analyze(allEvents, todayStr, opts = {}) {
  const maxStayNights = opts.maxStayNights || MAX_STAY_NIGHTS;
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

  const classified = ev.map(e => {
    const c = classifyEvent(e, maxStayNights);
    return { ...e, kind: c.kind, nights: c.nights, reason: c.reason };
  });
  const stays = classified.filter(c => c.kind === 'stay');
  const blocks = classified.filter(c => c.kind === 'block');

  // back-to-backs / gaps from real stays only
  const backToBacks = []; // checkout and next check-in same day — no gap to deliver into
  const gaps = [];        // vacant windows — good delivery drop windows
  for (let i = 0; i < stays.length - 1; i++) {
    const gap = daysBetween(stays[i].end, stays[i + 1].start);
    if (gap <= 0) backToBacks.push({ turn_date: stays[i].end, next_in: stays[i + 1].start });
    else gaps.push({ from: stays[i].end, to: stays[i + 1].start, nights: gap });
  }

  // turns = guest checkouts; velocity over trailing/upcoming 90 days
  const turns = stays.map(e => e.end);
  const inWindow = (dateStr, lo, hi) => d(dateStr) >= d(lo) && d(dateStr) <= d(hi);
  const minus90 = new Date(d(today) - 90 * dayMs).toISOString().split('T')[0];
  const plus90 = new Date(d(today) + 90 * dayMs).toISOString().split('T')[0];
  const turnsTrailing90 = turns.filter(t => inWindow(t, minus90, today)).length;
  const turnsNext90 = turns.filter(t => inWindow(t, today, plus90)).length;

  const mapRange = e => ({ in: e.start, out: e.end, nights: e.nights, label: e.summary || '', reason: e.reason || '' });
  const upcoming = stays.filter(e => d(e.end) >= d(today)).map(mapRange);
  const upcomingBlocks = blocks.filter(e => d(e.end) >= d(today)).map(mapRange);
  const upcomingBackToBacks = backToBacks.filter(b => d(b.turn_date) >= d(today));
  const upcomingGaps = gaps.filter(g => d(g.to) >= d(today));

  return {
    bookings: stays.length,
    blocksCount: upcomingBlocks.length,
    turnsTrailing90,
    turnsNext90,
    upcoming,
    blocks: upcomingBlocks,
    backToBacks: upcomingBackToBacks,
    gaps: upcomingGaps,
    max_stay_nights: maxStayNights
  };
}

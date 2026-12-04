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

// Parse VEVENTs into booked ranges. We keep SUMMARY / UID / STATUS and whether
// the event carries a reservation URL — those are how we tell a real guest
// booking from an owner block, and how we drop cancelled reservations.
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
    const st = ev.match(/STATUS[^:\n]*:\s*([A-Za-z]+)/);
    const summary = sm ? sm[1].trim() : '';
    const uid = um ? um[1].trim() : '';
    const status = st ? st[1].trim().toUpperCase() : '';
    // Airbnb real bookings embed a "Reservation URL: https://…/reservations/…"
    const hasResUrl = /https?:\/\/\S*reservation/i.test(ev) || /reservation\s*url/i.test(ev);
    events.push({ start, end, summary, uid, status, hasResUrl });
  }
  return events;
}

const dayMs = 86400000;
const d = s => new Date(s + 'T00:00:00Z').getTime();
const daysBetween = (a, b) => Math.round((d(b) - d(a)) / dayMs);

// Nothing legit at a high-end STR runs past two weeks — longer busy ranges are
// owner blocks / off-market holds, not guest turns.
const MAX_STAY_NIGHTS = 14;

// Classify a single range: 'cancelled' (drop it), 'tentative' (unconfirmed hold,
// exclude from confirmed turns), 'block' (owner/offline, exclude from turns), or
// 'stay' (real guest turn). Keyword/UID patterns are drawn from the OTA/PMS feed
// matrix in docs/ical-feed-formats.md.
//
// Signal priority:
//  1. STATUS:CANCELLED -> cancelled. Only PMS re-emitters send this; native OTA
//     feeds just drop the event (handled by reading fresh each time).
//  2. Confirmed-reservation signal is captured first and PROTECTS the event: a
//     clearly "Reserved"/"Booked" range, a reservation URL, or a reservation UID
//     is never reclassified as a block on a label alone.
//  3. tentative/hold (VRBO "Tentative - Name", Hostfully toggle) -> not a
//     guaranteed turn, so excluded from cadence.
//  4. duration > cap -> block. Platform-agnostic backstop.
//  5. explicit block -> block. Airbnb owner blocks carry a "calendar-block" UID;
//     cross-platform block language = not available / unavailable / blocked /
//     maintenance / owner / hold. Bare "closed" is deliberately NOT a trigger,
//     because Booking.com writes real guests as "CLOSED - [Guest Name]"; we key
//     on "not available" instead (its block phrasing is "CLOSED - Not available").
export function classifyEvent(e, maxStayNights = MAX_STAY_NIGHTS) {
  const nights = daysBetween(e.start, e.end);
  const s = (e.summary || '').toLowerCase();
  const uid = (e.uid || '').toLowerCase();
  const status = (e.status || '').toUpperCase();

  if (status === 'CANCELLED') return { kind: 'cancelled', nights, reason: 'STATUS:CANCELLED' };

  const reserved = /reserv|\bbooked\b/.test(s) || e.hasResUrl || /reservation[@-]/.test(uid);

  if (/\btentative\b/.test(s))
    return { kind: 'tentative', nights, reason: 'tentative hold — unconfirmed' };

  if (nights > maxStayNights)
    return { kind: 'block', nights, reason: nights + ' nights (over ' + maxStayNights + '-night cap)' };

  const blockByUid = /calendar-block|block@|-block-/.test(uid);
  const blockByWord = /(not available|unavailable|\bblocked?\b|maintenance|owner|\bhold\b|not for rent|do not rent|do not disturb)/.test(s);
  if ((blockByUid || blockByWord) && !reserved)
    return { kind: 'block', nights, reason: blockByUid ? 'owner block (UID)' : 'labeled "' + (e.summary || 'unavailable') + '"' };

  return { kind: 'stay', nights, reason: '' };
}

// Union several calendars and derive the cadence signals we care about.
// Drops cancelled events, dedupes cross-platform duplicates (same start+end),
// classifies each range, and computes turns/back-to-backs/gaps from REAL STAYS
// ONLY — so a long block or a cancelled booking can't manufacture a phantom turn.
export function analyze(allEvents, todayStr, opts = {}) {
  const maxStayNights = opts.maxStayNights || MAX_STAY_NIGHTS;
  const today = todayStr || new Date().toISOString().split('T')[0];

  // classify, then drop cancelled BEFORE dedupe so a cancelled twin can't win
  let classified = allEvents
    .map(e => ({ ...e, _c: classifyEvent(e, maxStayNights) }))
    .filter(e => e._c.kind !== 'cancelled');

  // dedupe exact duplicates (same booking synced across platforms)
  const seen = new Set();
  let ev = [];
  for (const e of classified) {
    const k = e.start + '_' + e.end;
    if (seen.has(k)) continue;
    seen.add(k);
    ev.push(e);
  }
  ev.sort((a, b) => d(a.start) - d(b.start));

  const stays = ev.filter(c => c._c.kind === 'stay');
  // blocks + tentative holds — both excluded from confirmed turns; the reason
  // field distinguishes them in the UI.
  const blocks = ev.filter(c => c._c.kind === 'block' || c._c.kind === 'tentative');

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

  const mapRange = e => ({ in: e.start, out: e.end, nights: e._c.nights, label: e.summary || '', reason: e._c.reason || '' });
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

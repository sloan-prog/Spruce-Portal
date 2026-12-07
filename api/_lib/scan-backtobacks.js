import { parseICal, analyze } from './ical.js';

// Shared back-to-back scan used by both the admin board (live) and the morning
// cron (persisted). For every active property that has calendar URLs, it fetches
// and unions the feeds, classifies, and pulls the upcoming back-to-backs — the
// turns with no gap to deliver into — within the horizon window.
//
// A dead or slow calendar URL is skipped, not fatal: one bad feed can't blank a
// property, and one bad property can't blank the scan.
export async function scanBackToBacks(supabase, opts = {}) {
  const withinDays = opts.withinDays || 14;
  const today = new Date().toISOString().split('T')[0];
  const horizon = new Date(Date.now() + withinDays * 86400000).toISOString().split('T')[0];

  const { data: props, error } = await supabase
    .from('properties')
    .select('property_id, property_name, zone, drop_off_point, ical_urls, active')
    .not('ical_urls', 'is', null);
  if (error) throw new Error(error.message);

  const results = [];
  for (const p of (props || [])) {
    if (p.active === false) continue;
    const urls = Array.isArray(p.ical_urls) ? p.ical_urls.filter(Boolean) : [];
    if (!urls.length) continue;

    let events = [];
    for (const url of urls) {
      try {
        const r = await fetch(url, { headers: { 'User-Agent': 'Spruce-Portal/1.0 (back-to-back scan)' } });
        if (!r.ok) continue;
        events = events.concat(parseICal(await r.text()));
      } catch (e) { /* skip a dead feed */ }
    }
    if (!events.length) continue;

    const cadence = analyze(events, today);
    for (const b of (cadence.backToBacks || [])) {
      if (b.turn_date > horizon) continue;               // YYYY-MM-DD compares lexically
      results.push({
        property_id: p.property_id,
        property_name: p.property_name || p.property_id,
        zone: (p.zone === undefined ? null : p.zone),
        drop_off_point: p.drop_off_point || null,
        turn_date: b.turn_date,
        next_in: b.next_in,
        days_until: Math.round(
          (new Date(b.turn_date + 'T00:00:00Z') - new Date(today + 'T00:00:00Z')) / 86400000
        )
      });
    }
  }

  // soonest turns first
  results.sort((a, b) => (a.turn_date < b.turn_date ? -1 : a.turn_date > b.turn_date ? 1 : 0));
  return { today, withinDays, backToBacks: results };
}

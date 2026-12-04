import { requireAdmin } from './_lib/requireAdmin.js';
import { createClient } from '@supabase/supabase-js';
import { parseICal, analyze, classifyEvent } from './_lib/ical.js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Read a property's OTA calendars (ical_urls jsonb array, up to 4), union them,
// and return the real booking cadence: upcoming stays, back-to-backs (turns with
// no gap to deliver into), and vacant windows (good drop windows). This is what
// replaces the static bookings_90d guess — the calendars know the actual turns.
export default async function handler(req, res) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

  const propertyId = req.query.property_id || (req.body && req.body.property_id);
  if (!propertyId) {
    return res.status(400).json({ success: false, error: 'property_id required' });
  }

  try {
    const { data: prop, error } = await supabase
      .from('properties')
      .select('property_id, property_name, ical_urls')
      .eq('property_id', propertyId)
      .single();

    if (error || !prop) {
      return res.status(404).json({ success: false, error: 'property not found' });
    }

    const urls = Array.isArray(prop.ical_urls) ? prop.ical_urls.filter(Boolean) : [];
    if (!urls.length) {
      return res.status(200).json({
        success: true,
        property_id: prop.property_id,
        property_name: prop.property_name,
        sources: [],
        cadence: null,
        message: 'No calendar URLs saved for this property yet.'
      });
    }

    // ?debug=1 returns every parsed event raw (label, UID tail, status, how it
    // classified) so the owner can see exactly what each OTA feed emits.
    const debug = req.query.debug === '1' || req.query.debug === 'true';

    // Fetch each calendar; keep going if one fails so a single dead URL
    // doesn't blank the whole read.
    const sources = [];
    let allEvents = [];
    const debugEvents = [];
    for (const url of urls) {
      const host = redact(url);
      try {
        const r = await fetch(url, {
          headers: { 'User-Agent': 'Spruce-Portal/1.0 (calendar sync)' }
        });
        if (!r.ok) {
          sources.push({ url: host, ok: false, error: 'HTTP ' + r.status });
          continue;
        }
        const text = await r.text();
        const events = parseICal(text);
        allEvents = allEvents.concat(events);
        sources.push({ url: host, ok: true, events: events.length });
        if (debug) {
          for (const e of events) {
            const c = classifyEvent(e);
            debugEvents.push({
              host,
              in: e.start,
              out: e.end,
              nights: c.nights,
              summary: e.summary,
              uid_tail: (e.uid || '').slice(-38),
              status: e.status || '',
              has_res_url: !!e.hasResUrl,
              kind: c.kind,
              reason: c.reason
            });
          }
        }
      } catch (e) {
        sources.push({ url: host, ok: false, error: e.message });
      }
    }

    const today = new Date().toISOString().split('T')[0];
    const cadence = analyze(allEvents, today);

    const payload = {
      success: true,
      property_id: prop.property_id,
      property_name: prop.property_name,
      as_of: today,
      sources,
      cadence
    };
    if (debug) payload.events = debugEvents.sort((a, b) => (a.in < b.in ? -1 : 1));
    return res.status(200).json(payload);
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

// OTA export URLs carry a secret token in the path — don't echo the whole thing
// back to the browser. Show enough to tell which platform it is.
function redact(url) {
  try {
    const u = new URL(url);
    return u.hostname + '/…';
  } catch {
    return 'calendar';
  }
}

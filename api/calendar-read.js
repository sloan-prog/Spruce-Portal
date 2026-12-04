import { requireAdmin } from './_lib/requireAdmin.js';
import { createClient } from '@supabase/supabase-js';
import { parseICal, analyze } from './_lib/ical.js';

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

    // Fetch each calendar; keep going if one fails so a single dead URL
    // doesn't blank the whole read.
    const sources = [];
    let allEvents = [];
    for (const url of urls) {
      try {
        const r = await fetch(url, {
          headers: { 'User-Agent': 'Spruce-Portal/1.0 (calendar sync)' }
        });
        if (!r.ok) {
          sources.push({ url: redact(url), ok: false, error: 'HTTP ' + r.status });
          continue;
        }
        const text = await r.text();
        const events = parseICal(text);
        allEvents = allEvents.concat(events);
        sources.push({ url: redact(url), ok: true, events: events.length });
      } catch (e) {
        sources.push({ url: redact(url), ok: false, error: e.message });
      }
    }

    const today = new Date().toISOString().split('T')[0];
    const cadence = analyze(allEvents, today);

    return res.status(200).json({
      success: true,
      property_id: prop.property_id,
      property_name: prop.property_name,
      as_of: today,
      sources,
      cadence
    });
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

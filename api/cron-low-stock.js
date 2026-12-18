const { createClient } = require('@supabase/supabase-js');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

/**
 * Daily low-stock sweep. Runs at 6am Central via Vercel Cron (see vercel.json:
 * schedule "0 12 * * *" = 12:00 UTC = 6am CST / 7am CDT).
 *
 * Flags every DRIVER item that is at/below its min_threshold at an active
 * property and writes a fresh daily snapshot into low_stock_alerts. A DRIVER
 * going low is exactly what trips a box, so these are the properties that need
 * a box today — the same rule the ordering board uses, pushed to you instead of
 * waiting for you to open the board.
 *
 * Idempotent: it replaces today's snapshot on each run.
 *
 * Auth: Vercel sends `Authorization: Bearer $CRON_SECRET`. When CRON_SECRET is
 * set on the project, any caller without it is rejected (same as process-intake).
 */
module.exports = async function handler(req, res) {
  const secret = process.env.CRON_SECRET;
  if (!secret || (req.headers.authorization || '') !== `Bearer ${secret}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const today = new Date().toISOString().split('T')[0];

    const [{ data: stock }, { data: cat }, { data: props }, { data: openBoxes }] = await Promise.all([
      supabase.from('property_stock').select('property_id, item_code, current_on_hand, min_threshold, target_par'),
      supabase.from('item_catalog').select('item_code, item_name, reorder_priority'),
      supabase.from('properties').select('property_id, property_name, plan_type, active'),
      supabase.from('property_boxes').select('property_id, status').in('status', ['PACKED', 'DELIVERED'])
    ]);

    const cmap = {}; (cat || []).forEach(c => { cmap[c.item_code] = c; });
    const pmap = {}; (props || []).forEach(p => { pmap[p.property_id] = p; });
    // a property with a box already in flight is "pending" — don't re-alert it
    const pending = new Set((openBoxes || []).map(b => b.property_id));

    const alerts = [];
    (stock || []).forEach(s => {
      const c = cmap[s.item_code];
      const p = pmap[s.property_id];
      if (!c || c.reorder_priority !== 'DRIVER') return;   // only drivers trip a box
      if (!p || p.active === false) return;                // active properties only
      if (pending.has(s.property_id)) return;              // box already in flight
      const onHand = Number(s.current_on_hand);
      const min = Number(s.min_threshold);
      if (onHand === null || isNaN(onHand) || isNaN(min)) return;
      if (onHand > min) return;                            // not low yet
      const par = Number(s.target_par || 0);
      alerts.push({
        alert_id: today + ':' + s.property_id + ':' + s.item_code,
        alert_date: today,
        property_id: s.property_id,
        property_name: p.property_name || null,
        plan_type: p.plan_type || null,
        item_code: s.item_code,
        item_name: c.item_name || s.item_code,
        on_hand: onHand,
        threshold: min,
        suggested_qty: par > onHand ? par - onHand : 0,
        resolved: false
      });
    });

    // fresh snapshot for today (idempotent re-run)
    await supabase.from('low_stock_alerts').delete().eq('alert_date', today);
    if (alerts.length) {
      const { error } = await supabase.from('low_stock_alerts').insert(alerts);
      if (error) return res.status(500).json({ success: false, error: error.message });
    }

    const properties = [...new Set(alerts.map(a => a.property_id))];
    return res.status(200).json({
      success: true,
      date: today,
      alerts: alerts.length,
      properties_needing_box: properties.length,
      properties
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

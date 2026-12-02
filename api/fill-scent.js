import { requireAdmin } from './_lib/requireAdmin.js';
import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const JUG_CODE = 'SCT-004'; // bulk scent oil, tracked in Atelier by "fills"

// One action closes the scent loop: stamp the property's refresh date
// (clears its 10-week due flag) AND draw `qty` fills from the jug in
// Atelier inventory. qty defaults to 1 (one property refresh = one fill).
export default async function handler(req, res) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    const propertyId = body.property_id;
    const qty = Math.max(1, parseInt(body.qty, 10) || 1);
    const today = new Date().toISOString().split('T')[0]; // YYYY-MM-DD

    if (!propertyId) {
      return res.status(400).json({ success: false, error: 'Missing property_id' });
    }

    // 1) stamp the property's scent refresh
    const { error: pErr } = await supabase
      .from('properties')
      .update({ scent_last_refreshed: today, updated_at: new Date().toISOString() })
      .eq('property_id', propertyId);
    if (pErr) return res.status(400).json({ success: false, error: pErr.message });

    // 2) draw `qty` fills from the jug in Atelier inventory (manual decrement)
    const { data: jug } = await supabase
      .from('warehouse_stock')
      .select('units_on_hand, reorder_point')
      .eq('item_code', JUG_CODE)
      .maybeSingle();

    let jugOnHand = null, jugLow = false, jugTracked = false;
    if (jug) {
      jugTracked = true;
      jugOnHand = Math.max(0, Number(jug.units_on_hand ?? 0) - qty);
      jugLow = Number(jug.reorder_point ?? 0) > 0 && jugOnHand <= Number(jug.reorder_point);
      await supabase
        .from('warehouse_stock')
        .update({ units_on_hand: jugOnHand, updated_at: new Date().toISOString() })
        .eq('item_code', JUG_CODE);
    }

    return res.status(200).json({
      success: true,
      scent_last_refreshed: today,
      qty,
      jug_tracked: jugTracked,   // false if the jug isn't in warehouse_stock
      jug_on_hand: jugOnHand,    // fills remaining
      jug_low: jugLow
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

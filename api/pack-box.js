import { requireAdmin } from './_lib/requireAdmin.js';
import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Confirm-Packed: create a box (status PACKED) and decrement the Atelier
// (WAREHOUSE_PICK). Property on-hand is intentionally NOT touched here — it is
// audit-only. The box is in-transit; it becomes "real" at delivery
// (confirm-delivery) and is reconciled by the owner's final audit (RESTOCKED).
// The box carries its priced supplies so it can bill at cost on delivery.
// Body: { property_id, items: [{item_code, qty}], note }
export default async function handler(req, res) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

  if (req.method !== 'POST') return res.status(405).json({ success: false, error: 'Method not allowed' });
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    const propertyId = body.property_id;
    const items = (body.items || []).filter(it => Number(it.qty) > 0);
    if (!propertyId) return res.status(400).json({ success: false, error: 'Missing property_id' });
    if (!items.length) return res.status(400).json({ success: false, error: 'No items to pack' });

    // property (naming) + catalog (pricing)
    const { data: prop } = await supabase
      .from('properties').select('property_name, plan_type').eq('property_id', propertyId).maybeSingle();
    const { data: cat } = await supabase
      .from('item_catalog').select('item_code, item_name, cost_per_unit');
    const cmap = {}; (cat || []).forEach(c => { cmap[c.item_code] = c; });

    const results = [];
    const detail = [];
    for (const it of items) {
      const qty = Number(it.qty);
      const c = cmap[it.item_code] || {};

      // --- decrement WAREHOUSE (the goods really left the Atelier) ---
      const { data: wh } = await supabase
        .from('warehouse_stock').select('units_on_hand').eq('item_code', it.item_code).maybeSingle();
      const whBefore = Number(wh?.units_on_hand ?? 0);
      const whAfter = whBefore - qty; // may go negative if oversold — flagged in UI
      await supabase.from('warehouse_stock')
        .update({ units_on_hand: whAfter, last_order_date: new Date().toISOString().split('T')[0], updated_at: new Date().toISOString() })
        .eq('item_code', it.item_code);
      await supabase.from('stock_adjustments').insert({
        property_id: propertyId, item_code: it.item_code, location_type: 'WAREHOUSE',
        qty_change: -qty, qty_before: whBefore, qty_after: whAfter,
        reason_code: 'WAREHOUSE_PICK', note: body.note || ('Packed box for ' + propertyId), created_by: 'admin'
      });

      // property_stock.current_on_hand is deliberately NOT changed here — the
      // final audit is the only thing that sets it.

      const unitCost = c.cost_per_unit != null ? Number(c.cost_per_unit) : 0;
      detail.push({
        item_code: it.item_code,
        item_name: c.item_name || it.item_code,
        qty,
        unit_cost: Math.round(unitCost * 10000) / 10000,
        ext: Math.round(qty * unitCost * 100) / 100
      });
      results.push({ item_code: it.item_code, qty, warehouse_after: whAfter, warehouse_negative: whAfter < 0 });
    }

    const suppliesTotal = Math.round(detail.reduce((s, d) => s + d.ext, 0) * 100) / 100;

    // create the box (PACKED) — this makes the property "pending"
    const { data: box, error: boxErr } = await supabase.from('property_boxes').insert({
      property_id: propertyId,
      property_name: prop?.property_name || null,
      plan_type: prop?.plan_type || null,
      status: 'PACKED',
      supplies_total: suppliesTotal,
      supplies_detail: detail,
      note: body.note || null
    }).select('id').single();
    if (boxErr) return res.status(500).json({ success: false, error: boxErr.message });

    res.status(200).json({ success: true, box_id: box.id, status: 'PACKED', supplies_total: suppliesTotal, packed: results });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
}

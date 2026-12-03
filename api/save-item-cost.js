import { requireAdmin } from './_lib/requireAdmin.js';
import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Persist an item's cost on item_catalog (the billing source of truth) and
// mirror it to warehouse_stock.unit_cost so the Atelier display stays in sync.
// Accepts a bulk/pack cost + units per pack (derives per-unit) and/or a direct
// per-unit cost. A direct per-unit value, if sent, wins over the derived one.
export default async function handler(req, res) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    const itemCode = body.item_code;
    if (!itemCode) return res.status(400).json({ success: false, error: 'Missing item_code' });

    const num = v => (v === '' || v === null || v === undefined || isNaN(Number(v))) ? null : Number(v);
    const costPerPack = num(body.cost_per_pack);
    const unitsPerPack = num(body.units_per_pack);
    let costPerUnit = num(body.cost_per_unit);

    // derive per-unit from the pack if a direct per-unit wasn't given
    if (costPerUnit == null && costPerPack != null && unitsPerPack && unitsPerPack > 0) {
      costPerUnit = costPerPack / unitsPerPack;
    }
    if (costPerUnit == null) {
      return res.status(400).json({ success: false, error: 'Enter a per-item cost, or a pack cost with units per pack.' });
    }
    costPerUnit = Math.round(costPerUnit * 10000) / 10000; // keep 4 dp

    const today = new Date().toISOString().split('T')[0];
    const catalogPatch = { cost_per_unit: costPerUnit, last_price_update: today };
    if (costPerPack != null) catalogPatch.cost_per_pack = costPerPack;
    if (unitsPerPack != null) catalogPatch.units_per_pack = unitsPerPack;

    const { error: cErr } = await supabase.from('item_catalog').update(catalogPatch).eq('item_code', itemCode);
    if (cErr) return res.status(400).json({ success: false, error: cErr.message });

    // mirror to warehouse_stock (ignore if the item isn't stocked there)
    await supabase.from('warehouse_stock')
      .update({ unit_cost: costPerUnit, updated_at: new Date().toISOString() })
      .eq('item_code', itemCode);

    return res.status(200).json({
      success: true,
      item_code: itemCode,
      cost_per_unit: costPerUnit,
      cost_per_pack: costPerPack,
      units_per_pack: unitsPerPack,
      last_price_update: today
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

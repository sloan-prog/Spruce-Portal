import { requireAdmin } from './_lib/requireAdmin.js';
import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Deliveries that count as pass-through (goods that actually reached a property)
const BILLABLE = ['BOX_EXPECTED', 'RESTOCK_DELIVERY'];

/*
  Pass-through supplies rollup.

  For a billing window, sums every delivery that reached a property
  (BOX_EXPECTED + RESTOCK_DELIVERY, qty_change > 0) priced at cost
  (the snapshot stock_adjustments.unit_cost, else item_catalog.cost_per_unit),
  grouped per property. That is EXACTLY what passed through — it scales
  with bookings automatically, no estimate.

  Input (POST JSON):
    week_start, week_end : 'YYYY-MM-DD' (inclusive). Omit both only with all:true.
    all     : true  -> no date filter (backfill / test the whole ledger)
    commit  : true  -> write supplies_total + supplies_detail onto the matching
                       invoicing_queue row (property_id + week_start + week_end),
                       and set total = coalesce(subtotal,0) + supplies_total.
                       Default (false) is a dry run: compute + return, write nothing.

  The rollup only UPDATES existing queue rows (the weekly cleaning/add-on billing
  owns row creation). Properties with supplies but no matching row are returned
  under `unmatched` so nothing is silently dropped.
*/
export default async function handler(req, res) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const all = body.all === true;
    const commit = body.commit === true;
    const weekStart = body.week_start || null;
    const weekEnd = body.week_end || null;

    if (!all && (!weekStart || !weekEnd)) {
      return res.status(400).json({ success: false, error: 'Provide week_start and week_end (YYYY-MM-DD), or all:true.' });
    }

    // 1) pull billable deliveries in the window
    let q = supabase
      .from('stock_adjustments')
      .select('property_id, item_code, qty_change, unit_cost, created_at')
      .eq('location_type', 'PROPERTY')
      .in('reason_code', BILLABLE)
      .gt('qty_change', 0);
    if (!all) {
      q = q.gte('created_at', weekStart).lte('created_at', weekEnd + 'T23:59:59.999Z');
    }
    const { data: moves, error: mErr } = await q;
    if (mErr) return res.status(400).json({ success: false, error: mErr.message });

    // 2) catalog costs + names
    const { data: cat } = await supabase
      .from('item_catalog').select('item_code, item_name, cost_per_unit');
    const cmap = {}; (cat || []).forEach(c => { cmap[c.item_code] = c; });

    // 3) group per property, then per item
    const byProp = {}; // property_id -> { total, items: {item_code -> {qty, unit_cost, item_name}} }
    (moves || []).forEach(m => {
      const pid = m.property_id || 'UNASSIGNED';
      const c = cmap[m.item_code] || {};
      const unitCost = m.unit_cost != null ? Number(m.unit_cost) : (c.cost_per_unit != null ? Number(c.cost_per_unit) : 0);
      const p = byProp[pid] || (byProp[pid] = { total: 0, items: {} });
      const it = p.items[m.item_code] || (p.items[m.item_code] = { item_code: m.item_code, item_name: c.item_name || m.item_code, qty: 0, unit_cost: unitCost });
      it.qty += Number(m.qty_change);
      it.unit_cost = unitCost; // latest known cost for this item
    });

    const results = [];
    for (const pid of Object.keys(byProp)) {
      const detail = Object.values(byProp[pid].items).map(it => ({
        item_code: it.item_code,
        item_name: it.item_name,
        qty: it.qty,
        unit_cost: Math.round(it.unit_cost * 10000) / 10000,
        ext: Math.round(it.qty * it.unit_cost * 100) / 100
      }));
      const supplies_total = Math.round(detail.reduce((s, d) => s + d.ext, 0) * 100) / 100;
      results.push({ property_id: pid, supplies_total, lines: detail.length, detail });
    }
    results.sort((a, b) => b.supplies_total - a.supplies_total);

    // 4) optionally write onto the matching invoicing_queue rows
    const written = [];
    const unmatched = [];
    if (commit && !all) {
      for (const r of results) {
        const { data: qrow } = await supabase
          .from('invoicing_queue')
          .select('id, subtotal')
          .eq('property_id', r.property_id)
          .eq('week_start', weekStart)
          .eq('week_end', weekEnd)
          .maybeSingle();
        if (!qrow) { unmatched.push({ property_id: r.property_id, supplies_total: r.supplies_total }); continue; }
        const total = Math.round(((Number(qrow.subtotal) || 0) + r.supplies_total) * 100) / 100;
        await supabase.from('invoicing_queue').update({
          supplies_total: r.supplies_total,
          supplies_detail: r.detail,
          total,
          updated_at: new Date().toISOString()
        }).eq('id', qrow.id);
        written.push({ property_id: r.property_id, supplies_total: r.supplies_total, invoice_total: total });
      }
    }

    const grand_total = Math.round(results.reduce((s, r) => s + r.supplies_total, 0) * 100) / 100;

    return res.status(200).json({
      success: true,
      period: all ? 'ALL' : { week_start: weekStart, week_end: weekEnd },
      committed: commit && !all,
      property_count: results.length,
      grand_total,
      properties: results.map(r => ({ property_id: r.property_id, supplies_total: r.supplies_total, lines: r.lines, detail: r.detail })),
      written: commit && !all ? written : undefined,
      unmatched: commit && !all ? unmatched : undefined
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

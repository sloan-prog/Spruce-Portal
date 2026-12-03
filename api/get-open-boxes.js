import { requireAdmin } from './_lib/requireAdmin.js';
import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Open boxes for the admin "Boxes out, not stocked" card: PACKED (not yet
// delivered) and DELIVERED (not yet restocked), with days-waiting on the
// delivered ones. A box sitting DELIVERED for days = a unit that may greet the
// next guest half-stocked — the thing to chase.
export default async function handler(req, res) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

  try {
    const { data } = await supabase.from('property_boxes')
      .select('id, property_id, property_name, status, supplies_total, packed_at, delivered_at')
      .in('status', ['PACKED', 'DELIVERED'])
      .order('delivered_at', { ascending: true, nullsFirst: false });

    const now = Date.now();
    const boxes = (data || []).map(b => {
      let days_waiting = null;
      if (b.status === 'DELIVERED' && b.delivered_at) {
        days_waiting = Math.floor((now - new Date(b.delivered_at).getTime()) / 86400000);
      }
      return { ...b, days_waiting, stale: days_waiting != null && days_waiting >= 1 };
    });

    res.status(200).json({
      success: true,
      boxes,
      packed: boxes.filter(b => b.status === 'PACKED').length,
      delivered_not_stocked: boxes.filter(b => b.status === 'DELIVERED').length,
      stale: boxes.filter(b => b.stale).length
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
}

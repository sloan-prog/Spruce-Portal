import { requireAdmin } from './_lib/requireAdmin.js';
import { createClient } from '@supabase/supabase-js';
import { sendSms } from './_lib/notify.js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Flip a box PACKED -> DELIVERED: stamp delivered_at, mark it billable (its
// supplies_total is the at-cost charge that fires at delivery), and text the
// owner (Twilio; dormant until creds are set). Property on-hand stays
// audit-only; the box is reconciled to RESTOCKED by the owner's next final audit.
// Body: { box_id }  OR  { property_id }  (delivers that property's open PACKED box)
export default async function handler(req, res) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
  if (req.method !== 'POST') return res.status(405).json({ success: false, error: 'Method not allowed' });

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;

    // locate the box to deliver
    let box;
    if (body.box_id) {
      const { data } = await supabase.from('property_boxes').select('*').eq('id', body.box_id).maybeSingle();
      box = data;
    } else if (body.property_id) {
      const { data } = await supabase.from('property_boxes').select('*')
        .eq('property_id', body.property_id).eq('status', 'PACKED')
        .order('packed_at', { ascending: false }).limit(1).maybeSingle();
      box = data;
    } else {
      return res.status(400).json({ success: false, error: 'Provide box_id or property_id.' });
    }
    if (!box) return res.status(404).json({ success: false, error: 'No matching box to deliver.' });
    if (box.status !== 'PACKED') {
      return res.status(409).json({ success: false, error: `Box is ${box.status}, not PACKED.` });
    }

    const now = new Date().toISOString();
    await supabase.from('property_boxes')
      .update({ status: 'DELIVERED', delivered_at: now, updated_at: now })
      .eq('id', box.id);

    // owner alert (Twilio-ready; dormant until configured)
    let ownerSms = { sent: false, reason: 'no-owner' };
    const { data: prop } = await supabase.from('properties')
      .select('owner_id, property_name').eq('property_id', box.property_id).maybeSingle();
    if (prop?.owner_id) {
      const { data: owner } = await supabase.from('owners')
        .select('owner_phone').eq('owner_id', prop.owner_id).maybeSingle();
      ownerSms = await sendSms({
        to: owner?.owner_phone,
        body: `Your Vellum box for ${box.property_name || prop.property_name || 'your property'} has been delivered — please have it stocked before your next guest.`
      });
    }
    if (ownerSms.sent) {
      await supabase.from('property_boxes').update({ owner_notified_at: now }).eq('id', box.id);
    }

    return res.status(200).json({
      success: true,
      box_id: box.id,
      status: 'DELIVERED',
      delivered_at: now,
      // the at-cost charge to run through Stripe (billed=false until charged)
      bill: { supplies_total: box.supplies_total, detail: box.supplies_detail },
      owner_sms: ownerSms
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

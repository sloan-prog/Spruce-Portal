import { requireAdmin } from './_lib/requireAdmin.js';
import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Records the date the in-unit signature scent (room spray + reed
// diffuser) was last refreshed. The admin property-detail page flags a
// refresh as due on a 10-week cadence, mirroring the linen refresh flag.
// Additive + idempotent: it only ever updates properties.scent_last_refreshed
// (the same column the admin dashboard reads for its scent radar card).
export default async function handler(req, res) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    const propertyId = body.property_id;
    // accept either key for safety; canonical column is scent_last_refreshed
    const scentDate = body.scent_last_refreshed ?? body.scent_last_filled ?? null; // 'YYYY-MM-DD' or null to clear

    if (!propertyId) {
      return res.status(400).json({ success: false, error: 'Missing property_id' });
    }

    const { data, error } = await supabase
      .from('properties')
      .update({
        scent_last_refreshed: scentDate,
        updated_at: new Date().toISOString()
      })
      .eq('property_id', propertyId)
      .select();

    if (error) {
      return res.status(400).json({ success: false, error: error.message });
    }

    return res.status(200).json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

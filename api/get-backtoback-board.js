import { requireAdmin } from './_lib/requireAdmin.js';
import { createClient } from '@supabase/supabase-js';
import { scanBackToBacks } from './_lib/scan-backtobacks.js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Admin "Back-to-backs ahead" board. Live scan across active properties so the
// dashboard always shows the truth from the calendars right now. ?days=N sets
// the horizon (default 14). At scale this can be pointed at the daily
// backtoback_alerts snapshot the cron writes instead of scanning live.
export default async function handler(req, res) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

  try {
    const withinDays = Number(req.query.days) || 14;
    const r = await scanBackToBacks(supabase, { withinDays });
    return res.status(200).json({ success: true, ...r, count: r.backToBacks.length });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

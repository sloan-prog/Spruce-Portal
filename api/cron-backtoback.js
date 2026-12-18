import { createClient } from '@supabase/supabase-js';
import { scanBackToBacks } from './_lib/scan-backtobacks.js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Morning back-to-back sweep. Runs at 6am Central via Vercel Cron (vercel.json
// schedule "0 12 * * *" = 12:00 UTC). Scans every active property's calendars,
// finds the upcoming back-to-backs (turns with no gap to deliver into), and
// writes a fresh daily snapshot into backtoback_alerts so the day's turns are
// flagged whether or not anyone opens the board.
//
// Idempotent: replaces today's snapshot on each run.
// Auth: Vercel sends `Authorization: Bearer $CRON_SECRET`.
export default async function handler(req, res) {
  const secret = process.env.CRON_SECRET;
  if (!secret || (req.headers.authorization || '') !== `Bearer ${secret}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const { today, backToBacks } = await scanBackToBacks(supabase, { withinDays: 14 });

    const rows = backToBacks.map(b => ({
      alert_id: today + ':' + b.property_id + ':' + b.turn_date,
      alert_date: today,
      property_id: b.property_id,
      property_name: b.property_name,
      turn_date: b.turn_date,
      next_in: b.next_in,
      days_until: b.days_until,
      zone: b.zone,
      drop_off_point: b.drop_off_point,
      resolved: false
    }));

    // fresh snapshot for today (idempotent re-run)
    await supabase.from('backtoback_alerts').delete().eq('alert_date', today);
    if (rows.length) {
      const { error } = await supabase.from('backtoback_alerts').insert(rows);
      if (error) return res.status(500).json({ success: false, error: error.message });
    }

    return res.status(200).json({
      success: true,
      date: today,
      back_to_backs: rows.length,
      properties: [...new Set(rows.map(r => r.property_id))]
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

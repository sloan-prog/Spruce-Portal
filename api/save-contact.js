import { requireAdmin } from './_lib/requireAdmin.js';
import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Upsert one contact. With an id -> update that row; without -> insert a new
// one and return it (so the page can hold onto the new id). Persists only when
// the admin hits Update, nothing auto-saves.
export default async function handler(req, res) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    const id = body.id || null;
    const fields = {
      name: (body.name || '').trim(),
      role: (body.role || '').trim() || null,
      email: (body.email || '').trim() || null,
      phone: (body.phone || '').trim() || null,
      updated_at: new Date().toISOString()
    };

    if (!fields.name && !fields.email && !fields.phone) {
      return res.status(400).json({ success: false, error: 'Enter at least a name, email, or number.' });
    }

    let data, error;
    if (id) {
      ({ data, error } = await supabase.from('contacts').update(fields).eq('id', id).select().single());
    } else {
      ({ data, error } = await supabase.from('contacts').insert(fields).select().single());
    }

    if (error) return res.status(400).json({ success: false, error: error.message });
    return res.status(200).json({ success: true, contact: data });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

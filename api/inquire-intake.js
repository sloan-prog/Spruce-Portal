const { createClient } = require('@supabase/supabase-js');
const Busboy = require('busboy');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

module.exports.config = { api: { bodyParser: false } };

/**
 * JotForm webhook for the website inquiry form ("Vellum Hospitality Inquiry").
 * Writes each submission into property_onboarding_submissions as a LEAD
 * (source = 'website_inquiry'), so it shows up in the admin onboarding pipeline.
 *
 * Optional protection: if INQUIRE_WEBHOOK_KEY is set on the Vercel project, the
 * webhook URL must include ?key=<that value>. Without it the endpoint accepts
 * any POST (same as discovery-intake).
 *
 * Field matching is done by JotForm field unique-name keywords (e.g. q4_yourName,
 * q9_streetAddress) rather than fixed question IDs, so renaming or reordering
 * questions in JotForm does not break it. The full submission is always kept in
 * `payload`, and anything not matched is appended to `notes`.
 */

function parseMultipart(req) {
  return new Promise((resolve, reject) => {
    const fields = {};
    const bb = Busboy({ headers: req.headers, limits: { fields: 300, fieldSize: 102400, parts: 500 } });
    bb.on('field', (name, val) => { fields[name] = val; });
    bb.on('finish', () => resolve(fields));
    bb.on('error', reject);
    req.pipe(bb);
  });
}

function toNum(v) {
  if (v == null || v === '') return null;
  const n = Number(String(v).replace(/[^0-9.]/g, ''));
  return isNaN(n) ? null : n;
}

// Flatten any JotForm value (string, array, {first,last}, {full}, address object) to text.
function flat(v) {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map(flat).filter(Boolean).join(', ');
  if (typeof v === 'object') {
    if (v.full) return String(v.full).trim();
    if (v.first !== undefined || v.last !== undefined) return [v.first, v.last].filter(Boolean).join(' ').trim();
    if (v.prefix !== undefined && v.area !== undefined) return [v.area, v.phone].filter(Boolean).join('');
    return Object.values(v).map(flat).filter(Boolean).join(', ');
  }
  return String(v).trim();
}

function prettyKey(k) {
  return k.replace(/^q\d+_/, '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').trim();
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const secret = process.env.INQUIRE_WEBHOOK_KEY;
  if (secret) {
    const url = new URL(req.url, 'http://x');
    if (url.searchParams.get('key') !== secret) return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const fields = await parseMultipart(req);
    let raw = fields;
    if (fields.rawRequest) { try { raw = JSON.parse(fields.rawRequest); } catch { raw = fields; } }

    // Only real question answers (JotForm keys look like q4_yourName).
    const entries = Object.keys(raw)
      .filter(k => /^q\d+_/.test(k))
      .map(k => ({ key: k, norm: k.replace(/^q\d+_/, '').toLowerCase(), value: raw[k], used: false }))
      .filter(e => flat(e.value) !== '');

    function take(re, exclude) {
      const e = entries.find(x => !x.used && re.test(x.norm) && !(exclude && exclude.test(x.norm)));
      if (!e) return null;
      e.used = true;
      return e;
    }
    const val = e => (e ? flat(e.value) : null);

    // Exact JotForm keys (locked from the first real submission, 12/10). Heuristics below
    // remain as a fallback if a question is ever deleted and re-created with a new key.
    function takeKey(k) {
      const e = entries.find(x => !x.used && x.key === k);
      if (!e) return null;
      e.used = true;
      return e;
    }
    const xEmail    = val(takeKey('q4_q4_email2'));
    const xName     = val(takeKey('q3_q3_fullname1'));
    const xPhone    = val(takeKey('q24_phoneNumber'));
    const xPrefer   = val(takeKey('q6_q6_dropdown4'));
    const xStreet   = val(takeKey('q8_q8_textbox6'));
    const xBuilding = val(takeKey('q9_q9_textbox7'));
    const xCity     = val(takeKey('q10_q10_textbox8'));
    const xZip      = val(takeKey('q11_q11_textbox9'));
    const xBeds     = toNum(val(takeKey('q12_q12_number10')));
    const xBaths    = toNum(val(takeKey('q13_q13_number11')));
    const xSleeps   = toNum(val(takeKey('q14_q14_number12')));
    const xListing  = val(takeKey('q15_q15_textbox13'));
    const xManaged  = val(takeKey('q17_q17_dropdown15'));
    const xBookings = val(takeKey('q18_q18_number16'));
    const xOwned    = val(takeKey('q19_q19_number17'));
    const xExtra    = val(takeKey('q22_q22_textarea20'));
    const xServices = val(takeKey('q26_selectAll'));

    const email    = xEmail    || val(take(/email/));
    const phone    = xPhone    || val(take(/phone/));
    const street   = xStreet   || val(take(/street|address/));
    const building = xBuilding || val(take(/building|unit/));
    const city     = xCity     || val(take(/city/));
    const zip      = xZip      || val(take(/zip|postal/));
    const beds     = xBeds   != null ? xBeds   : toNum(val(take(/bed/)));
    const baths    = xBaths  != null ? xBaths  : toNum(val(take(/bath/)));
    const sleeps   = xSleeps != null ? xSleeps : toNum(val(take(/sleep/)));
    const listing  = xListing  || val(take(/listing|link|url|portfolio/));
    const prefer   = xPrefer   || val(take(/prefer/));
    const managed  = xManaged  || val(take(/manag/));
    const bookings = xBookings || val(take(/booking|turnover/));
    const owned    = xOwned    || val(take(/propert|owned/));
    const services = xServices || val(take(/select|apply|seek|elevate|service/));
    const extra    = xExtra    || val(take(/additional|note|know|information|comment/));
    const name     = xName     || val(take(/name/));

    // anything we did not recognise still gets recorded in notes
    const leftovers = entries.filter(e => !e.used).map(e => prettyKey(e.key) + ': ' + flat(e.value));

    const notes = [
      prefer   ? 'Preferred contact: ' + prefer : null,
      listing  ? 'Listing: ' + listing : null,
      managed  ? 'Managed: ' + managed : null,
      bookings ? 'Bookings/turnovers per month: ' + bookings : null,
      owned    ? 'Properties owned: ' + owned : null,
      services ? 'Interested in: ' + services : null,
      extra    ? 'Notes: ' + extra : null,
      ...leftovers
    ].filter(Boolean).join(' | ') || null;

    const row = {
      owner_name: name || null,
      owner_email: email || null,
      owner_phone: phone || null,
      property_street_address: street || null,
      building: building || null,
      property_city: city || null,
      property_zipcode: zip || null,
      bedrooms: beds,
      bathrooms: baths,
      sleeps: sleeps != null ? Math.round(sleeps) : null,
      onboarding_stage: 'LEAD',
      status: 'NEW',
      source: 'website_inquiry',
      submitted_at: new Date().toISOString(),
      notes,
      payload: raw
    };

    const { error } = await supabase.from('property_onboarding_submissions').insert(row);
    if (error) {
      console.error('inquire insert error:', error.message);
      return res.status(500).json({ error: error.message });
    }
    return res.status(200).json({ success: true });
  } catch (err) {
    console.error('inquire handler error:', err);
    return res.status(500).json({ error: err.message });
  }
};

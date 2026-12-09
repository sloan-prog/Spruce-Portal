/* POST /api/create-stripe-invoice
 *
 * Turns one row of invoicing_queue into a real Stripe invoice:
 *   1. Loads the queue row + its owner.
 *   2. Ensures the owner has a Stripe customer (creates + persists one if not).
 *   3. Builds itemized invoice lines from the queue's fee columns.
 *   4. Creates a draft invoice, attaches the items, and FINALIZES it
 *      (produces a hosted payment page + PDF) — but does NOT email the
 *      owner unless the request explicitly passes { send: true }.
 *   5. Writes the Stripe ids / urls / status back onto the queue row.
 *
 * Collection method is always `send_invoice` (the owner pays via the hosted
 * link). Auto-charging autopay owners on a saved card is intentionally left as
 * a documented next step below — it moves real money and should be enabled
 * deliberately, after this is proven in Stripe TEST mode.
 *
 * Env:  STRIPE_SECRET_KEY  (use a test key, sk_test_…, until proven)
 *       SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
 *
 * Admin-gated (requireAdmin). Test with a test key: the finalized invoice
 * appears in the Stripe test dashboard and the hosted_invoice_url opens a
 * test checkout — no real money moves.
 */
import Stripe from 'stripe';
import { createClient } from '@supabase/supabase-js';
import { requireAdmin } from './_lib/requireAdmin.js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Human-readable labels for the add-on fee columns, in invoice order.
// Edit the right-hand strings to change how a line reads to the owner.
const ADDON_LINES = [
  ['cleaning_total',        'Turnover cleaning'],
  ['addon_sprigs_fee',      'Sprigs — florals'],
  ['addon_scents_fee',      'Scents — signature scenting'],
  ['addon_spresso_fee',     'Spresso — coffee service'],
  ['addon_scapes_fee',      'Scapes — tablescapes'],
  ['addon_salutations_fee', 'Salutations — welcome gifts'],
  ['addon_shopped_fee',     'Shopped — concierge shopping'],
  ['supplies_total',        'Supplies — at cost'],
];

const money = (n) => Math.round(Number(n || 0) * 100); // dollars -> integer cents
const DUE_DAYS = 7;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  const auth = await requireAdmin(req);
  if (!auth.ok) return res.status(auth.status).json({ success: false, error: auth.error });

  if (!process.env.STRIPE_SECRET_KEY) {
    return res.status(500).json({
      success: false,
      error: 'Stripe is not configured. Add STRIPE_SECRET_KEY (a test key, sk_test_…) to the Vercel environment.',
    });
  }
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

  // Body may arrive parsed (object) or as a raw string depending on the runtime.
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
  body = body || {};
  const queueId = body.id || body.queue_id;
  const send = body.send === true;        // actually email the owner (default: no)
  const force = body.force === true;       // recreate even if one already exists

  if (!queueId) {
    return res.status(400).json({ success: false, error: 'Missing invoicing_queue id' });
  }

  // 1. Load the queue row.
  const { data: row, error: rowErr } = await supabase
    .from('invoicing_queue')
    .select('*')
    .eq('id', queueId)
    .single();
  if (rowErr || !row) {
    return res.status(404).json({ success: false, error: 'Invoice not found in queue' });
  }

  // Idempotency: don't silently create a duplicate.
  if (row.stripe_invoice_id && row.status !== 'FAILED' && !force) {
    return res.status(200).json({
      success: true,
      already_exists: true,
      stripe_invoice_id: row.stripe_invoice_id,
      hosted_invoice_url: row.stripe_hosted_invoice_url || '',
      status: row.stripe_invoice_status || row.status,
      message: 'This queue row already has a Stripe invoice. Pass { force: true } to recreate.',
    });
  }

  const markFailed = async (message) => {
    await supabase.from('invoicing_queue')
      .update({ status: 'FAILED', stripe_last_error: String(message).slice(0, 500) })
      .eq('id', queueId);
  };

  try {
    // 2. Load the owner and ensure a Stripe customer.
    const { data: owner } = await supabase
      .from('owners')
      .select('owner_id, owner_name, owner_email, billing_email, stripe_customer_id')
      .eq('owner_id', row.owner_id)
      .maybeSingle();

    const billTo = (owner && (owner.billing_email || owner.owner_email)) || row.owner_email;
    if (!billTo) throw new Error('No billing email on the owner or the invoice row.');

    let customerId = owner && owner.stripe_customer_id;
    if (!customerId) {
      const customer = await stripe.customers.create({
        email: billTo,
        name: (owner && owner.owner_name) || row.owner_name || undefined,
        metadata: { owner_id: String(row.owner_id || '') },
      });
      customerId = customer.id;
      if (owner) {
        await supabase.from('owners')
          .update({ stripe_customer_id: customerId })
          .eq('owner_id', row.owner_id);
      }
    }

    // 3. Build itemized lines from the fee columns.
    const lines = [];
    for (const [col, label] of ADDON_LINES) {
      const amt = money(row[col]);
      if (amt > 0) lines.push({ amount: amt, description: label });
    }
    // Reconcile to the authoritative `total` (covers tax, adjustments, rounding).
    const sum = lines.reduce((t, l) => t + l.amount, 0);
    const totalCents = money(row.total);
    const diff = totalCents - sum;
    if (Math.abs(diff) >= 1) {
      lines.push({ amount: diff, description: diff > 0 ? 'Account adjustment' : 'Credit / adjustment' });
    }
    if (lines.length === 0 || totalCents <= 0) {
      throw new Error('Invoice total is zero — nothing to bill.');
    }

    const period = row.week_start && row.week_end ? ` (${row.week_start} – ${row.week_end})` : '';
    const descr = `Vellum Hospitality — ${row.property_name || 'service'}${period}`;

    // 4. Draft invoice (no auto-advance, no stray pending items), attach lines, finalize.
    const draft = await stripe.invoices.create({
      customer: customerId,
      collection_method: 'send_invoice',
      days_until_due: DUE_DAYS,
      auto_advance: false,
      pending_invoice_items_behavior: 'exclude',
      description: descr,
      metadata: {
        queue_id: String(row.id),
        owner_id: String(row.owner_id || ''),
        property_id: String(row.property_id || ''),
        property_name: String(row.property_name || ''),
        week_start: String(row.week_start || ''),
        week_end: String(row.week_end || ''),
        source: 'spruce-portal',
      },
    });

    for (const line of lines) {
      await stripe.invoiceItems.create({
        customer: customerId,
        invoice: draft.id,
        currency: 'usd',
        amount: line.amount,
        description: line.description,
      });
    }

    let invoice = await stripe.invoices.finalizeInvoice(draft.id);

    // 5. Optionally email the owner. Off by default so this never messages a
    //    real person without an explicit { send: true }.
    if (send) {
      invoice = await stripe.invoices.sendInvoice(invoice.id);
    }

    // --- Autopay (charge a saved card automatically) — intentionally NOT wired. ---
    // When you're ready AND proven in test mode: for owners where
    // autopay_enabled && stripe_default_payment_method_id, create the invoice
    // with collection_method:'charge_automatically', default_payment_method set,
    // and auto_advance:true so Stripe charges the card on finalize.

    const update = {
      stripe_invoice_id: invoice.id,
      stripe_payment_intent_id: invoice.payment_intent || null,
      stripe_invoice_status: invoice.status,                 // 'open' once finalized
      stripe_hosted_invoice_url: invoice.hosted_invoice_url || '',
      stripe_pdf_url: invoice.invoice_pdf || '',
      payment_link: invoice.hosted_invoice_url || '',
      invoice_id: invoice.number || row.invoice_id || '',
      stripe_last_error: null,
    };
    if (send) { update.status = 'SENT'; update.sent_at = new Date().toISOString(); }

    await supabase.from('invoicing_queue').update(update).eq('id', queueId);

    return res.status(200).json({
      success: true,
      sent: send,
      stripe_invoice_id: invoice.id,
      invoice_number: invoice.number || '',
      status: invoice.status,
      hosted_invoice_url: invoice.hosted_invoice_url || '',
      pdf_url: invoice.invoice_pdf || '',
      amount_due: (invoice.amount_due || 0) / 100,
      customer_id: customerId,
    });
  } catch (err) {
    await markFailed(err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
}

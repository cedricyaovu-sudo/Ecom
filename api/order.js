// Returns the details of one completed Stripe Checkout Session for the order confirmation page.
// The session ID comes from Stripe's redirect back to the store. Details are served for 24 hours after checkout.
const CATALOG = require('./_catalog.js');
const STRIPE = 'https://api.stripe.com/v1';
const MAX_AGE_SECONDS = 24 * 60 * 60;
const BY_NAME = Object.fromEntries(Object.keys(CATALOG).map(id => [CATALOG[id].n, id]));

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  res.end(JSON.stringify(body));
}
const text = v => (typeof v === 'string' ? v.slice(0, 200) : '');
const cents = v => (Number.isFinite(v) ? v : 0);

module.exports = async (req, res) => {
  if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return send(res, 405, { error: 'method_not_allowed' }); }
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return send(res, 503, { error: 'not_configured' });

  let id = req.query && req.query.session_id;
  if (typeof id !== 'string') { try { id = new URL(req.url, 'http://x').searchParams.get('session_id'); } catch (e) { id = null; } }
  if (typeof id !== 'string' || !/^cs_(test|live)_[A-Za-z0-9]{10,200}$/.test(id)) return send(res, 400, { error: 'invalid_session' });

  let s;
  try {
    const r = await fetch((process.env.STRIPE_API_BASE || STRIPE) + '/checkout/sessions/' + id + '?expand[]=line_items', {
      headers: { Authorization: 'Bearer ' + key, 'Stripe-Version': process.env.STRIPE_API_VERSION || '2026-10-28.endive' },
      signal: AbortSignal.timeout(15000),
    });
    if (r.status === 404) return send(res, 404, { error: 'not_found' });
    s = await r.json();
    if (!r.ok) { console.error('Stripe order lookup failed:', r.status, s && s.error && (s.error.code || s.error.type), s && s.error && s.error.message); return send(res, 502, { error: 'lookup_failed' }); }
  } catch (e) {
    console.error('Stripe order lookup error:', e && e.message);
    return send(res, 502, { error: 'lookup_failed' });
  }

  if (!s || !s.metadata || s.metadata.source !== 'wigs-by-carly' || s.status !== 'complete') return send(res, 404, { error: 'not_found' });
  if (Date.now() / 1000 - s.created > MAX_AGE_SECONDS) return send(res, 410, { error: 'expired' });

  const who = s.customer_details || {};
  const shipTo = (s.collected_information && s.collected_information.shipping_details) || s.shipping_details || null;
  const a = (shipTo && shipTo.address) || who.address || null;
  const lines = s.line_items && Array.isArray(s.line_items.data) ? s.line_items.data : [];
  const totals = s.total_details || {};

  return send(res, 200, {
    ref: text(s.client_reference_id) || 'WBC-' + id.slice(-8).toUpperCase(),
    placed: s.created,
    live: s.livemode === true,
    paid: s.payment_status === 'paid' || s.payment_status === 'no_payment_required',
    email: text(who.email),
    name: text((shipTo && shipTo.name) || who.name),
    items: lines.map(l => ({ id: BY_NAME[l.description] || null, name: text(l.description), qty: l.quantity || 1, amount: cents(l.amount_subtotal) })),
    subtotal: cents(s.amount_subtotal),
    shipping: cents(totals.amount_shipping),
    tax: cents(totals.amount_tax),
    total: cents(s.amount_total),
    address: a ? { line1: text(a.line1), line2: text(a.line2), city: text(a.city), state: text(a.state), postal: text(a.postal_code), country: text(a.country) } : null,
  });
};

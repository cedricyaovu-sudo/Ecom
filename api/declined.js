// Tells the store whether a pay-later method turned down the last payment attempt on a checkout session, so the store can
// offer the shopper the next way to pay. It answers with the method's name only, never with customer or payment details.
const STRIPE = 'https://api.stripe.com/v1';
const PAY_LATER = ['affirm', 'klarna', 'afterpay_clearpay'];

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

module.exports = async (req, res) => {
  if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return send(res, 405, { error: 'method_not_allowed' }); }
  const key = process.env.STRIPE_SECRET_KEY;
  const sid = String((req.query && req.query.session_id) || new URL(req.url, 'http://x').searchParams.get('session_id') || '');
  if (!key || !/^cs_(test|live)_[A-Za-z0-9]{10,200}$/.test(sid)) return send(res, 200, { declined: null });
  try {
    const r = await fetch((process.env.STRIPE_API_BASE || STRIPE) + '/checkout/sessions/' + sid + '?expand[]=payment_intent', {
      headers: { Authorization: 'Bearer ' + key, 'Stripe-Version': process.env.STRIPE_API_VERSION || '2026-10-28.endive' },
      signal: AbortSignal.timeout(15000),
    });
    const s = r.ok ? await r.json() : null;
    // Only this store's own unfinished sessions from the last day are looked at.
    if (!s || !s.metadata || s.metadata.source !== 'wigs-by-carly' || s.status === 'complete' || Date.now() / 1000 - s.created > 86400) return send(res, 200, { declined: null });
    const pi = s.payment_intent && typeof s.payment_intent === 'object' ? s.payment_intent : null;
    const err = pi && pi.status === 'requires_payment_method' ? pi.last_payment_error : null;
    const type = err && err.payment_method && err.payment_method.type;
    if (PAY_LATER.includes(type)) console.log('Pay-later attempt did not go through:', type, err.code || '');
    return send(res, 200, { declined: PAY_LATER.includes(type) ? type : null });
  } catch (e) {
    return send(res, 200, { declined: null });
  }
};

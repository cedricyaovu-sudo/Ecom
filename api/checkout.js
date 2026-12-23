// Creates a Stripe Checkout Session for the bag. Prices come from the server-side catalog, never from the browser.
// Whether payments are real depends only on the key: a test key makes test sessions, a live key makes live ones.
// Use an account-level key. Stripe rejects an organization-level key here unless a Stripe-Context header is sent.
// Settings (Vercel environment variables): STRIPE_SECRET_KEY (required); optional SITE_URL, STRIPE_BNPL,
// STRIPE_SHIP_COUNTRIES, STRIPE_HOME_COUNTRY, STRIPE_TAX=on, STRIPE_API_VERSION. A change to any of them needs a new deployment.
const crypto = require('crypto');
const CATALOG = require('./_catalog.js');
const STRIPE = 'https://api.stripe.com/v1';
const PAY_LATER = ['affirm', 'klarna', 'afterpay_clearpay'];
// Never offered at checkout, whatever the Stripe Dashboard has switched on.
const NEVER = ['zip'];
// The store's own addresses.
const SITE_HOSTS = ['www.carlyworld.com', 'carlyworld.com', 'wigs-by-carly.vercel.app'];
const SHIPPING_CENTS = 899;
// Stripe's per-order ceilings for the pay-later methods, in cents. Above a ceiling the method is removed from checkout.
const CEILINGS = { afterpay_clearpay: 400000 };
const FLOORS = { affirm: 5000 };
const NAMES = { affirm: 'Affirm', klarna: 'Klarna', afterpay_clearpay: 'Afterpay' };
// Countries checkout accepts shipping addresses from. STRIPE_SHIP_COUNTRIES replaces the list.
const SHIP_COUNTRIES = 'US,CA,GB,AU';
// For a Stripe account in one of these countries, the pay-later methods only serve shoppers in that same country.
const SAME_COUNTRY_ONLY = ['US', 'CA', 'AU', 'NZ'];
// 'Australia', 'the United States'. Empty for a code that is not a real country.
const regionName = c => { try { const n = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' }).of(c); return n && n !== 'Unknown Region' ? (['US', 'GB', 'NL', 'PH', 'AE'].includes(c) ? 'the ' : '') + n : ''; } catch (e) { return ''; } };

function send(res, status, body, cache) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', cache || 'no-store');
  res.end(JSON.stringify(body));
}

async function stripe(key, method, path, params) {
  const r = await fetch((process.env.STRIPE_API_BASE || STRIPE) + path, {
    method,
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/x-www-form-urlencoded', 'Stripe-Version': process.env.STRIPE_API_VERSION || '2026-10-28.endive' },
    body: params ? params.toString() : undefined,
    signal: AbortSignal.timeout(15000),
  });
  let data = null;
  try { data = await r.json(); } catch (e) {}
  return { ok: r.ok, status: r.status, data };
}

// Which pay-later methods are switched on in the Stripe Dashboard, so the store only advertises what checkout will offer.
async function payLaterMethods(key) {
  if (process.env.STRIPE_BNPL) return process.env.STRIPE_BNPL.split(',').map(s => s.trim()).filter(m => PAY_LATER.includes(m));
  try {
    const out = await stripe(key, 'GET', '/payment_method_configurations?limit=20');
    const list = out.ok && out.data && Array.isArray(out.data.data) ? out.data.data : [];
    const cfg = list.find(c => c.is_default && c.active !== false) || list.find(c => c.active !== false);
    if (!cfg) return [];
    return PAY_LATER.filter(m => cfg[m] && cfg[m].available === true && cfg[m].display_preference && cfg[m].display_preference.value === 'on');
  } catch (e) { return []; }
}

// The country of the Stripe account, asked once and remembered while the function stays warm. STRIPE_HOME_COUNTRY overrides it.
let homeCountry = '';
async function accountCountry(key) {
  if (process.env.STRIPE_HOME_COUNTRY) return process.env.STRIPE_HOME_COUNTRY.trim().toUpperCase();
  if (homeCountry) return homeCountry;
  try {
    const out = await stripe(key, 'GET', '/account');
    if (out.ok && out.data && /^[A-Za-z]{2}$/.test(out.data.country || '')) { homeCountry = out.data.country.toUpperCase(); console.log('Stripe account country:', homeCountry); }
    else console.error('Stripe account country not available:', out.status);
  } catch (e) {}
  return homeCountry;
}

// Where the shopper is browsing from. Vercel adds this header to every request; it is empty when unknown.
const shopperCountry = req => (/^[A-Za-z]{2}$/.test(String(req.headers['x-vercel-ip-country'] || '')) ? String(req.headers['x-vercel-ip-country']).toUpperCase() : '');

module.exports = async (req, res) => {
  const key = process.env.STRIPE_SECRET_KEY;
  const configured = Boolean(key);

  // GET ?region=1 tells the store whether pay-later methods can serve this visitor, so it can hide every pay-in-4 mention
  // from visitors in other countries. Answered per visitor, so it is never stored by the CDN. Unknown means yes.
  if (req.method === 'GET' && /[?&]region(=|&|$)/.test(req.url || '')) {
    const here = shopperCountry(req);
    let payLater = true;
    if (configured && here) { const home = await accountCountry(key); if (home && SAME_COUNTRY_ONLY.includes(home) && here !== home) payLater = false; }
    return send(res, 200, { payLater }, 'private, max-age=600');
  }
  if (req.method === 'GET') {
    if (!configured) return send(res, 200, { configured, bnpl: [], shipping: SHIPPING_CENTS / 100 });
    return send(res, 200, { configured, bnpl: await payLaterMethods(key), shipping: SHIPPING_CENTS / 100 }, 'public, s-maxage=300, stale-while-revalidate=600');
  }
  if (req.method !== 'POST') { res.setHeader('Allow', 'GET, POST'); return send(res, 405, { error: 'method_not_allowed' }); }
  if (!configured) return send(res, 503, { error: 'not_configured' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = null; } }
  const items = body && Array.isArray(body.items) ? body.items : null;
  const pay = body && typeof body.pay === 'string' ? body.pay : '';
  if (!items || !items.length || items.length > 40) return send(res, 400, { error: 'invalid_items' });

  // Shoppers return to the address they shopped on, so their bag and confirmation page stay on one site.
  const host = String(req.headers.host || '').toLowerCase();
  const site = (process.env.SITE_URL || 'https://' + (SITE_HOSTS.includes(host) ? host : (process.env.VERCEL_PROJECT_PRODUCTION_URL || host))).replace(/\/$/, '');
  const p = new URLSearchParams();
  p.set('mode', 'payment');
  // Stripe replaces {CHECKOUT_SESSION_ID} itself; the confirmation page uses it to look the order up.
  p.set('success_url', site + '/?order=complete&session_id={CHECKOUT_SESSION_ID}');
  p.set('cancel_url', site + '/?order=cancelled');
  p.set('phone_number_collection[enabled]', 'true');
  (process.env.STRIPE_SHIP_COUNTRIES || SHIP_COUNTRIES).split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
    .forEach((c, i) => p.set(`shipping_address_collection[allowed_countries][${i}]`, c));

  p.set('shipping_options[0][shipping_rate_data][type]', 'fixed_amount');
  p.set('shipping_options[0][shipping_rate_data][display_name]', 'Standard shipping');
  p.set('shipping_options[0][shipping_rate_data][fixed_amount][amount]', String(SHIPPING_CENTS));
  p.set('shipping_options[0][shipping_rate_data][fixed_amount][currency]', 'usd');
  p.set('shipping_options[0][shipping_rate_data][delivery_estimate][minimum][unit]', 'day');
  p.set('shipping_options[0][shipping_rate_data][delivery_estimate][minimum][value]', '7');
  p.set('shipping_options[0][shipping_rate_data][delivery_estimate][maximum][unit]', 'day');
  p.set('shipping_options[0][shipping_rate_data][delivery_estimate][maximum][value]', '10');
  // Tax is not collected. Set STRIPE_TAX=on (with Stripe Tax set up in the Dashboard) to have Stripe add it.
  if (process.env.STRIPE_TAX === 'on') p.set('automatic_tax[enabled]', 'true');

  const seen = new Set(), summary = [];
  let cents = SHIPPING_CENTS;
  for (let i = 0; i < items.length; i++) {
    const id = items[i] && typeof items[i].id === 'string' ? items[i].id : '';
    const qty = Number(items[i] && items[i].qty);
    if (!Object.prototype.hasOwnProperty.call(CATALOG, id) || seen.has(id) || !Number.isInteger(qty) || qty < 1 || qty > 9) return send(res, 400, { error: 'invalid_items' });
    seen.add(id);
    const w = CATALOG[id], k = `line_items[${i}]`;
    p.set(k + '[quantity]', String(qty));
    p.set(k + '[price_data][currency]', 'usd');
    p.set(k + '[price_data][unit_amount]', String(Math.round(w.p * 100)));
    if (process.env.STRIPE_TAX === 'on') p.set(k + '[price_data][tax_behavior]', 'exclusive');
    cents += Math.round(w.p * 100) * qty;
    p.set(k + '[price_data][product_data][name]', w.n);
    p.set(k + '[price_data][product_data][description]', w.d);
    p.set(k + '[price_data][product_data][images][0]', site + '/' + w.img);
    p.set(k + '[price_data][product_data][metadata][sku]', id);
    summary.push(id + ' x' + qty);
  }
  // How the shopper pays. Normally checkout offers every method switched on in the Stripe Dashboard. After a pay-later method
  // turns an order down, the store sends the shopper back with `pay` set to one other pay-later method, or to 'full' for none.
  // A short note beside the Pay button says what to do if a pay-later method does not approve the order.
  const enabled = await payLaterMethods(key);
  const offered = enabled.filter(m => cents <= (CEILINGS[m] || Infinity) && cents >= (FLOORS[m] || 0));
  // Where the shopper is browsing from (Vercel adds this header) against where the Stripe account is. A shopper in another
  // country is told that the pay-later methods do not serve their country, instead of the note about approvals.
  const here = shopperCountry(req);
  const home = enabled.length && here ? await accountCountry(key) : '';
  const abroad = Boolean(home && here !== home && SAME_COUNTRY_ONLY.includes(home) && regionName(here) && regionName(home));
  const list = a => a.length > 1 ? a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1] : a[0];
  const FULL = 'by card, Apple Pay or your preferred payment method';
  let only = '', hint = '', excluded = NEVER.concat(Object.keys(CEILINGS).filter(m => cents > CEILINGS[m]));
  if (pay === 'full') excluded = NEVER.concat(PAY_LATER);
  else if (offered.includes(pay)) { only = pay; hint = `If ${NAMES[pay]} can't approve your order, use the back arrow to return to Wigs By Carly and check out for the full amount ${FULL} 🤗`; }
  else if (abroad) hint = `${list(enabled.map(m => NAMES[m]))} ${enabled.length > 1 ? 'are' : 'is'} not available in ${regionName(here)}. ${enabled.length > 1 ? 'They only work' : 'It only works'} for orders shipped within ${regionName(home)}. You can pay the full amount here ${FULL} 🤗`;
  else if (offered.length > 1) hint = `If ${offered.map(m => NAMES[m]).join(' or ')} can't approve your order, choose another option here, or pay the full amount ${FULL} 🤗`;
  else if (offered.length) hint = `If ${NAMES[offered[0]]} can't approve your order, you can pay the full amount here ${FULL} 🤗`;
  // plain leaves out the single-method restriction and the note, in case Stripe rejects either.
  const params = plain => {
    const q = new URLSearchParams(p);
    if (only && !plain) q.set('allowed_payment_method_types[0]', only);
    else excluded.forEach((m, i) => q.set(`excluded_payment_method_types[${i}]`, m));
    if (hint && !plain) q.set('custom_text[submit][message]', hint);
    return q;
  };
  // Order number shown to the shopper and on the payment in the Stripe Dashboard. Letters and digits that are hard to misread.
  const ref = 'WBC-' + Array.from(crypto.randomBytes(8), b => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('');
  p.set('client_reference_id', ref);
  p.set('payment_intent_data[description]', 'Wigs By Carly order ' + ref);
  p.set('payment_intent_data[metadata][order]', ref);
  p.set('metadata[order]', ref);
  p.set('metadata[source]', 'wigs-by-carly');
  p.set('metadata[items]', summary.join(', ').slice(0, 480));
  if (pay === 'full' || only) p.set('metadata[pay]', only || 'full');
  if (abroad) p.set('metadata[shopper_country]', here);

  try {
    let out = await stripe(key, 'POST', '/checkout/sessions', params(false));
    if (!out.ok && out.status === 400 && (only || hint)) {
      console.error('Stripe checkout retried without method restriction or note:', out.data && out.data.error && out.data.error.message);
      out = await stripe(key, 'POST', '/checkout/sessions', params(true));
    } else if (out.ok && (only || pay === 'full')) console.log('Checkout session after a pay-later decline:', only || 'full');
    if (!out.ok || !out.data || !out.data.url) {
      console.error('Stripe checkout failed:', out.status, out.data && out.data.error && (out.data.error.code || out.data.error.type), out.data && out.data.error && out.data.error.message);
      return send(res, 502, { error: 'checkout_failed' });
    }
    return send(res, 200, { url: out.data.url, id: out.data.id });
  } catch (e) {
    console.error('Stripe checkout error:', e && e.message);
    return send(res, 502, { error: 'checkout_failed' });
  }
};

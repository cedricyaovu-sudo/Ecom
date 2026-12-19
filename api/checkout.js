// Creates a Whop checkout for the bag. Prices come from the server-side catalog, never from the browser.
const CATALOG = require('./_catalog.js');
const BNPL_METHODS = ['klarna', 'afterpay_clearpay', 'zip', 'sezzle', 'splitit', 'claritypay'];

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

async function createCheckout(base, key, payload) {
  const r = await fetch(base + '/checkout_configurations', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) {}
  return { ok: r.ok, status: r.status, data, text };
}

module.exports = async (req, res) => {
  const key = process.env.WHOP_API_KEY, company = process.env.WHOP_COMPANY_ID, product = process.env.WHOP_PRODUCT_ID;
  const configured = Boolean(key && company && product);
  const bnpl = configured && process.env.WHOP_BNPL === '1';

  if (req.method === 'GET') return send(res, 200, { configured, bnpl });
  if (req.method !== 'POST') { res.setHeader('Allow', 'GET, POST'); return send(res, 405, { error: 'method_not_allowed' }); }
  if (!configured) return send(res, 503, { error: 'not_configured' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = null; } }
  const items = body && Array.isArray(body.items) ? body.items : null;
  if (!items || !items.length || items.length > 40) return send(res, 400, { error: 'invalid_items' });

  const lines = [], seen = new Set();
  let cents = 0, count = 0;
  for (const it of items) {
    const id = it && typeof it.id === 'string' ? it.id : '';
    const qty = Number(it && it.qty);
    if (!Object.prototype.hasOwnProperty.call(CATALOG, id) || seen.has(id) || !Number.isInteger(qty) || qty < 1 || qty > 9) return send(res, 400, { error: 'invalid_items' });
    seen.add(id);
    cents += Math.round(CATALOG[id].p * 100) * qty;
    count += qty;
    lines.push({ id, n: CATALOG[id].n, qty });
  }

  const site = process.env.SITE_URL || 'https://' + (process.env.VERCEL_PROJECT_PRODUCTION_URL || req.headers.host);
  const payload = {
    account_id: company,
    mode: 'payment',
    currency: 'usd',
    redirect_url: site.replace(/\/$/, '') + '/?order=complete',
    metadata: { source: 'wigs-by-carly', items: lines.map(l => l.id + ' x' + l.qty).join(', ').slice(0, 480), total: (cents / 100).toFixed(2) },
    variant: {
      product_id: product,
      title: `Wigs By Carly order, ${count} wig${count === 1 ? '' : 's'}`,
      description: lines.map(l => `${l.qty} x ${l.n}`).join('; ').slice(0, 1000),
      billing_type: 'one_time',
      initial_price: cents / 100,
      currency: 'usd',
      release_method: 'buy_now',
      visibility: 'hidden',
      force_create_new_plan: true,
    },
  };
  if (bnpl) payload.payment_method_configuration = { enabled: (process.env.WHOP_BNPL_METHODS || BNPL_METHODS.join(',')).split(',').map(s => s.trim()).filter(Boolean), disabled: [], include_platform_defaults: true };

  const base = (process.env.WHOP_API_BASE || 'https://api.whop.com/api/v1').replace(/\/$/, '');
  try {
    let out = await createCheckout(base, key, payload);
    if (!out.ok && payload.payment_method_configuration && out.status >= 400 && out.status < 500 && out.status !== 401 && out.status !== 403) {
      // The account may not have financing switched on yet. Retry with Whop's default payment methods.
      console.error('Whop rejected the pay-later configuration:', out.status, out.text.slice(0, 500));
      delete payload.payment_method_configuration;
      out = await createCheckout(base, key, payload);
    }
    if (!out.ok || !out.data || !out.data.purchase_url) {
      console.error('Whop checkout failed:', out.status, out.text.slice(0, 800));
      return send(res, 502, { error: 'checkout_failed' });
    }
    const url = out.data.purchase_url.startsWith('http') ? out.data.purchase_url : 'https://whop.com' + out.data.purchase_url;
    return send(res, 200, { url });
  } catch (e) {
    console.error('Whop checkout error:', e && e.message);
    return send(res, 502, { error: 'checkout_failed' });
  }
};

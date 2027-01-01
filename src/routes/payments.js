const express = require('express');
const pool = require('../db/pool');
const { requireAuth } = require('../auth');
const { publicLimiter } = require('../rateLimit');

const router = express.Router();

const METHODS = ['bankak', 'ocash', 'fawry', 'mycashi'];
const PLANS = ['pro', 'office'];

// Prices are placeholders until the data period ends (env-overridable):
// PAY_PRICES_JSON={"pro":15000,"office":40000,"featured30":10000}
function prices() {
  const base = { pro: 15000, office: 40000, featured30: 10000, currency: 'SDG' };
  try {
    const raw = JSON.parse(process.env.PAY_PRICES_JSON || '{}');
    return { ...base, ...raw };
  } catch { return base; }
}

// Account instructions per method, from env PAY_ACCOUNTS_JSON:
// {"bankak":{"holder":"...","account":"...","note":"..."}, ...}
// Empty/missing = method not yet configured (app shows "contact admin").
function accounts() {
  try {
    const raw = JSON.parse(process.env.PAY_ACCOUNTS_JSON || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch { return {}; }
}

function shape(o) {
  return {
    id: o.id,
    purpose: o.purpose_type,
    plan: o.plan || '',
    propertyId: o.property_id || null,
    days: o.days || 0,
    amount: Number(o.amount) || 0,
    currency: o.currency || 'SDG',
    method: o.method,
    reference: o.reference || '',
    proofUrl: o.proof_url || '',
    status: o.status,
    adminNote: o.admin_note || '',
    createdAt: o.created_at,
    decidedAt: o.decided_at || null,
  };
}

// GET /api/payments/methods -> public config for the upgrade screen.
router.get('/methods', publicLimiter, async (req, res) => {
  return res.json({ methods: METHODS, accounts: accounts(), prices: prices() });
});

// POST /api/payments/orders — start an upgrade order (pending confirmation).
router.post('/orders', requireAuth, async (req, res) => {
  try {
    const b = req.body || {};
    const purpose = b.purpose === 'featured' ? 'featured' : 'subscription';
    const method = METHODS.includes(b.method) ? b.method : null;
    if (!method) return res.status(400).json({ message: 'Invalid payment method' });
    const p = prices();
    let plan = '';
    let days = 0;
    let amount = 0;
    let propertyId = null;
    if (purpose === 'subscription') {
      plan = PLANS.includes(b.plan) ? b.plan : 'pro';
      days = [30, 90, 365].includes(Number(b.days)) ? Number(b.days) : 30;
      amount = Math.round((plan === 'office' ? p.office : p.pro) * (days / 30));
    } else {
      propertyId = Number(b.propertyId) || null;
      if (!propertyId) return res.status(400).json({ message: 'propertyId is required for featured' });
      const { rows } = await pool.query('SELECT owner_id FROM properties WHERE id = $1', [propertyId]);
      if (!rows[0]) return res.status(404).json({ message: 'Property not found' });
      if (Number(rows[0].owner_id) !== Number(req.user.id)) {
        return res.status(403).json({ message: 'You can only feature your own listings' });
      }
      days = 30;
      amount = p.featured30;
    }
    const { rows } = await pool.query(
      `INSERT INTO payment_orders (user_id, purpose_type, plan, property_id, days, amount, currency, method, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending') RETURNING *`,
      [req.user.id, purpose, plan, propertyId, days, amount, p.currency || 'SDG', method]
    );
    return res.json(shape(rows[0]));
  } catch (err) {
    console.error('payment order create:', err.message);
    return res.status(500).json({ message: 'Could not create payment order' });
  }
});

// POST /api/payments/orders/:id/proof { proofUrl|image, reference? }
// Owner attaches the transfer receipt (Cloudinary URL from /uploads/sign).
router.post('/orders/:id/proof', requireAuth, async (req, res) => {
  try {
    const b = req.body || {};
    const proofUrl = String(b.proofUrl || b.image || '').slice(0, 2000);
    if (!proofUrl) return res.status(400).json({ message: 'proofUrl is required' });
    const { rows } = await pool.query('SELECT user_id, status FROM payment_orders WHERE id = $1', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ message: 'Order not found' });
    if (Number(rows[0].user_id) !== Number(req.user.id)) return res.status(403).json({ message: 'Not your order' });
    if (rows[0].status !== 'pending') return res.status(409).json({ message: 'Order already decided' });
    const { rows: upd } = await pool.query(
      `UPDATE payment_orders SET proof_url = $1, reference = $2, status = 'submitted'
        WHERE id = $3 RETURNING *`,
      [proofUrl, String(b.reference || '').slice(0, 80), req.params.id]
    );
    return res.json(shape(upd[0]));
  } catch (err) {
    console.error('payment proof:', err.message);
    return res.status(500).json({ message: 'Could not attach proof' });
  }
});

// GET /api/payments/orders/mine — my orders (Dashboard upgrade history).
router.get('/orders/mine', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT * FROM payment_orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50',
      [req.user.id]
    );
    return res.json(rows.map(shape));
  } catch (err) {
    console.error('payment orders mine:', err.message);
    return res.status(500).json({ message: 'Could not load orders' });
  }
});

module.exports = router;
module.exports.shape = shape;
module.exports.METHODS = METHODS;

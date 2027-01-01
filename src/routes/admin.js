const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const pool = require('../db/pool');
const { requireAuth, requireAdmin } = require('../auth');
const { loginLimiter } = require('../rateLimit');
const bcrypt = require('bcryptjs');
const { pushToUser, pushToAdmins, pushToAllUsers } = require('../push');
const props = require('./properties');

const router = express.Router();

// Dedicated admin login: username + password from Render env
// (ADMIN_USER / ADMIN_PASSWORD). Secrets stay out of the code;
// rotate by changing the env values (Render redeploys automatically).
function adminCreds() {
  return {
    user: String(process.env.ADMIN_USER || '').trim(),
    pass: String(process.env.ADMIN_PASSWORD || ''),
  };
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const JWT_SECRET = process.env.JWT_SECRET || 'dev-only-secret';

// POST /api/admin/login { username, password } -> { token }
router.post('/login', loginLimiter, async (req, res) => {
  try {
    const { username, password } = req.body || {};
    const creds = adminCreds();
    if (!creds.user || !creds.pass) {
      return res.status(500).json({ message: 'Admin login is not configured' });
    }
    if (!username || !safeEqual(username, creds.user) || !safeEqual(password || '', creds.pass)) {
      return res.status(401).json({ message: 'Invalid admin credentials' });
    }
    const token = jwt.sign({ admin: true, name: 'admin' }, JWT_SECRET, { expiresIn: '12h' });
    return res.json({ token, user: { name: 'Administrator', email: '', role: 'Admin' } });
  } catch (err) {
    console.error('admin login:', err.message);
    return res.status(500).json({ message: 'Admin login failed' });
  }
});

router.use(requireAuth, requireAdmin);

function adminUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name || '',
    email: row.email || '',
    avatar: row.avatar || '',
    role: row.role || 'Landlord',
    phone: row.phone || '',
    whatsapp: row.whatsapp || '',
    email_verified: !!row.email_verified,
    created_at: row.created_at,
    last_login_at: row.last_login_at || null,
    has_password: !!row.password_hash,
    google_linked: !!row.google_sub,
    listings_count: Number(row.listings_count) || 0,
    office_name: row.office_name || '',
    license_image: row.license_image || '',
    verified: Number(row.verified) === 1,
    subscription_plan: ['free', 'pro', 'office'].includes(row.subscription_plan) ? row.subscription_plan : 'free',
    subscription_until: row.subscription_until || null,
  };
}

// GET /api/admin/fcm-status -> whether the push key is present and
// well-formed (never returns the secret itself).
router.get('/fcm-status', async (req, res) => {
  try {
    // How many admin app installs are registered for push (test alerts go
    // only to these — never to end users).
    let adminDevices = null;
    try {
      const cd = await pool.query('SELECT COUNT(*)::int AS n FROM admin_devices');
      adminDevices = cd.rows[0].n;
    } catch {
      /* table may not exist yet */
    }
    let sdk = false;
    let node = '';
    try {
      node = process.version || '';
      require.resolve('firebase-admin');
      sdk = true;
    } catch {
      sdk = false;
    }
    // eslint-disable-next-line global-require
    const { initFcm } = require('../push');
    const { steps } = initFcm();
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT || '';
    if (!raw) return res.json({ configured: false, reason: 'missing', sdk, node, steps, adminDevices });
    try {
      const j = JSON.parse(raw);
      if (!j.private_key || !j.client_email) {
        return res.json({ configured: false, parseOk: true, reason: 'missing-fields', sdk, node, steps, adminDevices });
      }
      return res.json({ configured: !!steps.init, parseOk: true, projectId: j.project_id || '', sdk, node, steps, adminDevices });
    } catch {
      return res.json({ configured: false, parseOk: false, reason: 'bad-json', sdk, node, steps, adminDevices });
    }
  } catch (err) {
    console.error('admin fcm-status:', err.message);
    return res.status(500).json({ message: 'Could not check push status' });
  }
});

// GET /api/admin/stats -> table counts (+ pending moderation queue size).
router.get('/stats', async (req, res) => {
  try {
    const [[u], [p], [f], [pd], [po]] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS n FROM users').then((r) => r.rows),
      pool.query('SELECT COUNT(*)::int AS n FROM properties').then((r) => r.rows),
      pool.query('SELECT COUNT(*)::int AS n FROM favorites').then((r) => r.rows),
      pool.query("SELECT COUNT(*)::int AS n FROM properties WHERE status = 'pending'").then((r) => r.rows),
      // Office accounts still awaiting verification (registered with an
      // office name and/or a license document, not yet approved).
      pool.query(
        "SELECT COUNT(*)::int AS n FROM users WHERE verified = 0 AND (COALESCE(office_name, '') <> '' OR COALESCE(license_image, '') <> '')"
      ).then((r) => r.rows),
    ]);
    return res.json({ users: u.n, properties: p.n, favorites: f.n, pending: pd.n, pending_offices: po.n });
  } catch (err) {
    console.error('admin stats:', err.message);
    return res.status(500).json({ message: 'Could not load stats' });
  }
});

// GET /api/admin/users?q=&limit= -> newest first, no password hashes.
router.get('/users', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const vals = [];
    let where = '';
    if (q) {
      vals.push(`%${q}%`);
      where = `WHERE email ILIKE $1 OR name ILIKE $1`;
    }
    const { rows } = await pool.query(
      `SELECT u.*, (SELECT COUNT(*)::int FROM properties p WHERE p.owner_id = u.id) AS listings_count
       FROM users u ${where} ORDER BY u.id DESC LIMIT ${limit}`,
      vals
    );
    return res.json(rows.map(adminUser));
  } catch (err) {
    console.error('admin users:', err.message);
    return res.status(500).json({ message: 'Could not load users' });
  }
});

// PUT /api/admin/users/:id { name?, role?, phone?, whatsapp?, avatar?, email_verified? }
router.put('/users/:id', async (req, res) => {
  try {
    const body = req.body || {};
    const fields = [];
    const vals = [];
    const set = (col, v) => {
      vals.push(v);
      fields.push(`${col} = $${vals.length}`);
    };
    if (body.name !== undefined) set('name', String(body.name).slice(0, 120));
    if (body.avatar !== undefined) set('avatar', String(body.avatar).slice(0, 500000));
    if (body.role !== undefined) set('role', String(body.role).slice(0, 40));
    if (body.verified !== undefined) set('verified', body.verified ? 1 : 0);
    if (body.office_name !== undefined) set('office_name', String(body.office_name || '').slice(0, 80));
    if (body.phone !== undefined) {
      const canon = String(body.phone || '').replace(/\D/g, '').replace(/^(249|0)/, '');
      if (canon) {
        const { rows: taken } = await pool.query(
          "SELECT id FROM users WHERE REGEXP_REPLACE(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), '^(249|0)', '') = $1 AND id <> $2",
          [canon, req.params.id]
        );
        if (taken[0]) return res.status(400).json({ message: 'Phone number is already registered', code: 'PHONE_TAKEN' });
      }
      set('phone', canon);
    }
    if (body.whatsapp !== undefined) {
      set('whatsapp', String(body.whatsapp || '').replace(/\D/g, '').replace(/^(249|0)/, ''));
    }
    if (body.email_verified !== undefined) set('email_verified', !!body.email_verified);
    if (['free', 'pro', 'office'].includes(body.subscription_plan)) set('subscription_plan', body.subscription_plan);
    if (body.subscription_days !== undefined) {
      const days = Number(body.subscription_days) || 0;
      set('subscription_until', days > 0 ? new Date(Date.now() + days * 864e5).toISOString() : null);
    }
    if (!fields.length) {
      const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [req.params.id]);
      return res.json(adminUser(rows[0]));
    }
    vals.push(req.params.id);
    try {
      const { rows } = await pool.query(
        `UPDATE users SET ${fields.join(', ')} WHERE id = $${vals.length} RETURNING *`,
        vals
      );
      if (!rows[0]) return res.status(404).json({ message: 'User not found' });
      return res.json(adminUser(rows[0]));
    } catch (err) {
      // whatsapp column may predate the migration — save the rest.
      const m = err && err.message && err.message.match(/column "([^"]+)"/);
      if (m && m[1] === 'whatsapp') {
        const keep = fields.filter((f) => !f.startsWith('whatsapp ='));
        if (keep.length !== fields.length) {
          const bare = keep.map((f) => f.split(' = ')[0]);
          const { rows } = await pool.query(
            `UPDATE users SET ${keep.join(', ')} WHERE id = $${keep.length + 1} RETURNING *`,
            [...bare.map((c) => vals[fields.findIndex((f) => f.startsWith(c + ' ='))]), req.params.id]
          );
          if (!rows[0]) return res.status(404).json({ message: 'User not found' });
          return res.json(adminUser(rows[0]));
        }
      }
      throw err;
    }
  } catch (err) {
    console.error('admin user update:', err.message);
    return res.status(500).json({ message: 'Could not save user' });
  }
});

// POST /api/admin/users/:id/password { password } -> admin password reset.
// Stored hashes are never readable (bcrypt), so the admin can only SET a
// new password, never see the old one. Responds with the updated user.
router.post('/users/:id/password', async (req, res) => {
  try {
    const password = String((req.body || {}).password || '');
    if (password.length < 6) {
      return res.status(400).json({ message: 'Password must be at least 6 characters' });
    }
    const { rows: existing } = await pool.query('SELECT id FROM users WHERE id = $1', [req.params.id]);
    if (!existing[0]) return res.status(404).json({ message: 'User not found' });
    const hash = await bcrypt.hash(password, 10);
    await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, req.params.id]);
    return res.json({ ok: true });
  } catch (err) {
    console.error('admin password reset:', err.message);
    return res.status(500).json({ message: 'Could not reset password' });
  }
});

// POST /api/admin/devices { token, platform } -> register the Aqaree Admin
// app's FCM token so new-listing alerts reach this device even when closed.
router.post('/devices', async (req, res) => {
  try {
    const token = String((req.body || {}).token || '').trim();
    if (!token) return res.status(400).json({ message: 'Token is required' });
    const platform = String((req.body || {}).platform || 'android').slice(0, 20);
    await pool.query(
      `INSERT INTO admin_devices (token, platform) VALUES ($1, $2)
       ON CONFLICT (token) DO UPDATE SET platform = $2, updated_at = NOW()`,
      [token, platform]
    );
    return res.json({ ok: true });
  } catch (err) {
    console.error('admin device register:', err.message);
    return res.status(500).json({ message: 'Could not register device' });
  }
});

// POST /api/admin/push-test -> send a test alert to all admin devices.
// Note: this never touches end users — it exists so the admin can confirm
// their own phone(s) are registered before real alerts matter.
router.post('/push-test', async (req, res) => {
  try {
    const result = await pushToAdmins({
      title: 'إشعار تجريبي — عقاري أدمن',
      body: 'لو وصلتك هذه الرسالة فالإشعارات تعمل بشكل صحيح',
      data: { type: 'test' },
    });
    let devices = null;
    try {
      const cd = await pool.query('SELECT COUNT(*)::int AS n FROM admin_devices');
      devices = cd.rows[0].n;
    } catch {
      /* ignore */
    }
    return res.json({ ...result, devices });
  } catch (err) {
    console.error('admin push test:', err.message);
    return res.status(500).json({ message: 'Could not send test push' });
  }
});

// POST /api/admin/broadcast { title, body } -> a custom message from the
// admin to EVERY user: saved as an unread in-app notification for each
// account (shows in the app's Notifications screen) and delivered as a
// system push to all registered devices — even when the app is closed.
router.post('/broadcast', async (req, res) => {
  try {
    const title = String((req.body || {}).title || '').trim();
    const body = String((req.body || {}).body || '').trim();
    // audience: 'all' (default) | 'verified' (admin-approved offices only).
    const audience = String((req.body || {}).audience || 'all') === 'verified' ? 'verified' : 'all';
    if (!title || !body) {
      return res.status(400).json({ message: 'Title and message are required' });
    }
    if (title.length > 80 || body.length > 500) {
      return res.status(400).json({ message: 'Message too long (title 80 / message 500 chars max)' });
    }
    const ins = await pool.query(
      `INSERT INTO notifications (user_id, type, title, body)
       SELECT id, 'broadcast', $1, $2 FROM users ${audience === 'verified' ? 'WHERE verified = 1' : ''}`,
      [title, body]
    );
    const notified = ins.rowCount || 0;
    const push = await pushToAllUsers({
      title,
      body,
      data: { type: 'broadcast', route: '/notifications' },
      verifiedOnly: audience === 'verified',
    });
    return res.json({ notified, ...push });
  } catch (err) {
    console.error('admin broadcast:', err.message);
    return res.status(500).json({ message: 'Could not send broadcast' });
  }
});

// DELETE /api/admin/users/:id -> user + their favorites + their listings.
router.delete('/users/:id', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT id FROM users WHERE id = $1', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ message: 'User not found' });
    const { rows: owned } = await pool.query('SELECT id FROM properties WHERE owner_id = $1', [req.params.id]);
    for (const r of owned) {
      // eslint-disable-next-line no-await-in-loop
      await props.deletePropertyCascade(r.id);
    }
    await pool.query('DELETE FROM favorites WHERE user_id = $1', [req.params.id]);
    await pool.query('DELETE FROM notifications WHERE user_id = $1', [req.params.id]);
    await pool.query('DELETE FROM users WHERE id = $1', [req.params.id]);
    return res.json({ ok: true, removedListings: owned.length });
  } catch (err) {
    console.error('admin user delete:', err.message);
    return res.status(500).json({ message: 'Could not delete user' });
  }
});

// GET /api/admin/properties?q=&limit= -> newest first with owner email.
router.get('/properties', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const vals = [];
    let where = '';
    if (q) {
      vals.push(`%${q}%`);
      const n = vals.length;
      where = `WHERE (p.title ILIKE $${n} OR p.location ILIKE $${n})`;
    }
    const { rows } = await pool.query(
      `SELECT p.*, u.email AS owner_email FROM properties p LEFT JOIN users u ON u.id = p.owner_id ${where} ORDER BY p.id DESC LIMIT ${limit}`,
      vals
    );
    return res.json(
      rows.map((r) => ({
        id: r.id,
        title: r.title || '',
        location: r.location || '',
        price: Number(r.price) || 0,
        currency: r.currency || 'SDG',
        type: r.type || '',
        beds: Number(r.beds) || 0,
        status: r.status || 'approved',
        availability: ['available', 'rented', 'sold'].includes(r.availability) ? r.availability : 'available',
        featured: !!(r.featured_until && new Date(r.featured_until) > new Date()),
        views: Number(r.views_count) || 0,
        owner_email: r.owner_email || '',
        created_at: r.created_at,
      }))
    );
  } catch (err) {
    console.error('admin properties:', err.message);
    return res.status(500).json({ message: 'Could not load properties' });
  }
});

// GET /api/admin/properties/:id -> full listing (any status) + owner info.
// The public endpoint hides pending listings, so moderation needs this.
router.get('/properties/:id', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT p.*, u.email AS owner_email, u.name AS owner_name
       FROM properties p LEFT JOIN users u ON u.id = p.owner_id WHERE p.id = $1`,
      [req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ message: 'Property not found' });
    const r = rows[0];
    let images = [];
    let amenities = [];
    try { images = typeof r.images === 'string' ? JSON.parse(r.images || '[]') : (r.images || []); } catch { images = []; }
    try { amenities = typeof r.amenities === 'string' ? JSON.parse(r.amenities || '[]') : (r.amenities || []); } catch { amenities = []; }
    return res.json({
      id: r.id,
      title: r.title || '',
      title_ar: r.title_ar || '',
      location: r.location || '',
      location_ar: r.location_ar || '',
      description: r.description || '',
      description_ar: r.description_ar || '',
      price: Number(r.price) || 0,
      currency: r.currency || 'SDG',
      type: r.type || '',
      listing_type: r.listing_type || '',
      beds: Number(r.beds) || 0,
      baths: Number(r.baths) || 0,
      size: r.size || '',
      floor: r.floor || '',
      furnished: r.furnished || '',
      images,
      amenities,
      status: r.status || 'approved',
      owner_email: r.owner_email || '',
      owner_name: r.owner_name || '',
      contact_name: r.contact_name || '',
      phone: r.phone || '',
      created_at: r.created_at,
    });
  } catch (err) {
    console.error('admin property detail:', err.message);
    return res.status(500).json({ message: 'Could not load listing' });
  }
});

// PUT /api/admin/properties/:id -> same write path as the app (tolerates
// pending migrations). Accepts the listing-form payload + images[] URLs.
router.put('/properties/:id', async (req, res) => {
  try {
    const { rows: existing } = await pool.query('SELECT * FROM properties WHERE id = $1', [req.params.id]);
    if (!existing[0]) return res.status(404).json({ message: 'Property not found' });
    const prev = existing[0];
    // Bridge DB snake_case to the form's camelCase so untouched fields
    // (e.g. the Arabic title) survive a partial edit.
    const b = props.pickBody({
      titleAr: prev.title_ar,
      locationAr: prev.location_ar,
      descriptionAr: prev.description_ar,
      ...prev,
      ...(req.body || {}),
    });
    const bodyImages = Array.isArray((req.body || {}).images)
      ? (req.body.images || []).filter((x) => typeof x === 'string' && x)
      : existing[0].images;
    const pairs = [
      ['title', b.title], ['title_ar', b.titleAr], ['location', b.location],
      ['location_ar', b.locationAr], ['description', b.description],
      ['description_ar', b.descriptionAr], ['price', b.price], ['currency', b.currency],
      ['phone', b.phone], ['whatsapp', b.whatsapp], ['size', b.size],
      ['amenities', JSON.stringify(b.amenities)],
      ['floor', b.floor], ['furnished', b.furnished],
      ['latitude', b.latitude], ['longitude', b.longitude],
      ['contact_name', b.contactName], ['email', b.email],
      ['listing_type', b.listingType], ['type', b.type],
      ['beds', b.beds], ['baths', b.baths],
      ['images', JSON.stringify(Array.isArray(bodyImages) ? bodyImages : [])],
      ...(b.status ? [['status', b.status]] : []),
      ...(b.availability ? [['availability', b.availability], ['last_confirmed_at', new Date().toISOString()]] : []),
      ...((req.body || {}).featured_days !== undefined
        ? [['featured_until', Number(req.body.featured_days) > 0 ? new Date(Date.now() + Number(req.body.featured_days) * 864e5).toISOString() : null]]
        : []),
    ];
    await props.updateProperty(req.params.id, pairs);
    // Notify the owner when moderation flips the listing's fate.
    let push = null;
    try {
      const prevStatus = prev.status || 'approved';
      if (b.status && (b.status === 'approved' || b.status === 'rejected') && b.status !== prevStatus && prev.owner_id) {
        await pool.query(
          `INSERT INTO notifications (user_id, type, property_id, property_title, property_title_ar)
           VALUES ($1, $2, $3, $4, $5)`,
          [prev.owner_id, b.status, prev.id, prev.title || '', prev.title_ar || '']
        );
        push = await pushToUser(prev.owner_id, {
          title: b.status === 'approved' ? 'تم اضافة منشورك بنجاح' : 'لم تتم الموافقة على منشورك',
          body: prev.title || '',
          data: { propertyId: prev.id, route: `/property/${prev.id}`, type: b.status },
        });
      }
    } catch (notifyErr) {
      console.error('moderation notify:', notifyErr.message);
    }
    const { rows: full } = await pool.query('SELECT * FROM properties WHERE id = $1', [req.params.id]);
    return res.json({ ok: true, id: full[0].id, push: push || undefined });
  } catch (err) {
    console.error('admin property update:', err.message);
    return res.status(500).json({ message: 'Could not save listing' });
  }
});

// DELETE /api/admin/properties/:id
router.delete('/properties/:id', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT id FROM properties WHERE id = $1', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ message: 'Property not found' });
    await props.deletePropertyCascade(req.params.id);
    return res.json({ ok: true });
  } catch (err) {
    console.error('admin property delete:', err.message);
    return res.status(500).json({ message: 'Could not delete listing' });
  }
});

// GET /api/admin/analytics -> full report aggregates for the web dashboard.
router.get('/analytics', async (req, res) => {
  try {
    const q = async (sql, vals) => (await pool.query(sql, vals)).rows;
    const [
      byStatus, byAvailability, byType, byListingType, plans,
      totals, trendListings, trendUsers, topViewed, notifByType, adsStats,
    ] = await Promise.all([
      q(`SELECT COALESCE(status, 'approved') AS k, COUNT(*)::int AS n FROM properties GROUP BY 1`),
      q(`SELECT COALESCE(availability, 'available') AS k, COUNT(*)::int AS n FROM properties GROUP BY 1`),
      q(`SELECT COALESCE(type, 'Other') AS k, COUNT(*)::int AS n FROM properties GROUP BY 1 ORDER BY n DESC LIMIT 14`),
      q(`SELECT COALESCE(listing_type, 'Rent') AS k, COUNT(*)::int AS n FROM properties GROUP BY 1`),
      q(`SELECT COALESCE(subscription_plan, 'free') AS k, COUNT(*)::int AS n FROM users GROUP BY 1`).catch(() => []),
      q(`SELECT
           (SELECT COUNT(*)::int FROM users) AS users,
           (SELECT COUNT(*)::int FROM properties) AS properties,
           (SELECT COUNT(*)::int FROM favorites) AS favorites,
           (SELECT COALESCE(SUM(views_count), 0)::int FROM properties) AS views,
           (SELECT COUNT(*)::int FROM properties WHERE featured_until > now()) AS featured,
           (SELECT COUNT(*)::int FROM users WHERE verified = 1) AS verified_offices`),
      q(`SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS d, COUNT(*)::int AS n
           FROM properties WHERE created_at > now() - interval '14 days' GROUP BY 1 ORDER BY 1`),
      q(`SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS d, COUNT(*)::int AS n
           FROM users WHERE created_at > now() - interval '14 days' GROUP BY 1 ORDER BY 1`),
      q(`SELECT id, title, title_ar, type, views_count FROM properties ORDER BY views_count DESC NULLS LAST LIMIT 10`),
      q(`SELECT type AS k, COUNT(*)::int AS n FROM notifications GROUP BY 1 ORDER BY n DESC LIMIT 10`).catch(() => []),
      q(`SELECT (COUNT(*))::int AS total, (COUNT(*) FILTER (WHERE active))::int AS active FROM ads`).catch(() => [{ total: 0, active: 0 }]),
    ]);
    const pack = (rows) => Object.fromEntries(rows.map((r) => [r.k, r.n]));
    return res.json({
      totals: totals[0],
      byStatus: pack(byStatus),
      byAvailability: pack(byAvailability),
      byType,
      byListingType: pack(byListingType),
      plans: pack(plans),
      trendListings: trendListings,
      trendUsers: trendUsers,
      topViewed,
      notifByType: pack(notifByType),
      ads: adsStats[0] || { total: 0, active: 0 },
    });
  } catch (err) {
    console.error('admin analytics:', err.message);
    return res.status(500).json({ message: 'Could not load analytics' });
  }
});

// --- Ads management (monetization rail; activation is manual) ---
router.get('/ads', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM ads ORDER BY sort_order ASC, id ASC');
    return res.json(rows);
  } catch (err) {
    console.error('admin ads list:', err.message);
    return res.status(500).json({ message: 'Could not load ads' });
  }
});

router.post('/ads', async (req, res) => {
  try {
    const b = req.body || {};
    const { rows } = await pool.query(
      `INSERT INTO ads (title_ar, title_en, body_ar, body_en, image_url, link_url, active, sort_order, starts_at, ends_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [
        String(b.titleAr || ''), String(b.title || ''), String(b.bodyAr || ''), String(b.body || ''),
        String(b.image || ''), String(b.link || ''), b.active !== false,
        Number(b.sortOrder) || 0, b.startsAt || null, b.endsAt || null,
      ]
    );
    return res.json(rows[0]);
  } catch (err) {
    console.error('admin ads create:', err.message);
    return res.status(500).json({ message: 'Could not create ad' });
  }
});

router.put('/ads/:id', async (req, res) => {
  try {
    const b = req.body || {};
    const fields = [];
    const vals = [];
    const set = (col, v) => { vals.push(v); fields.push(`${col} = $${vals.length}`); };
    if (b.titleAr !== undefined) set('title_ar', String(b.titleAr));
    if (b.title !== undefined) set('title_en', String(b.title));
    if (b.bodyAr !== undefined) set('body_ar', String(b.bodyAr));
    if (b.body !== undefined) set('body_en', String(b.body));
    if (b.image !== undefined) set('image_url', String(b.image));
    if (b.link !== undefined) set('link_url', String(b.link));
    if (b.active !== undefined) set('active', !!b.active);
    if (b.sortOrder !== undefined) set('sort_order', Number(b.sortOrder) || 0);
    if (b.startsAt !== undefined) set('starts_at', b.startsAt || null);
    if (b.endsAt !== undefined) set('ends_at', b.endsAt || null);
    if (!fields.length) return res.status(400).json({ message: 'Nothing to update' });
    vals.push(req.params.id);
    const { rows } = await pool.query(`UPDATE ads SET ${fields.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals);
    if (!rows[0]) return res.status(404).json({ message: 'Ad not found' });
    return res.json(rows[0]);
  } catch (err) {
    console.error('admin ads update:', err.message);
    return res.status(500).json({ message: 'Could not update ad' });
  }
});

router.delete('/ads/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM ads WHERE id = $1', [req.params.id]);
    return res.json({ ok: true });
  } catch (err) {
    console.error('admin ads delete:', err.message);
    return res.status(500).json({ message: 'Could not delete ad' });
  }
});

// GET /api/admin/reports -> viewer "no longer available" reports (newest).
router.get('/reports', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT n.id, n.created_at, n.property_id, n.property_title, n.property_title_ar, n.actor_name,
              p.availability, p.status
         FROM notifications n LEFT JOIN properties p ON p.id = n.property_id
        WHERE n.type = 'status_report'
        ORDER BY n.created_at DESC LIMIT 100`
    );
    return res.json(rows);
  } catch (err) {
    console.error('admin reports:', err.message);
    return res.status(500).json({ message: 'Could not load reports' });
  }
});

// POST /api/admin/reports/:id/dismiss -> drop a handled report.
router.post('/reports/:id/dismiss', async (req, res) => {
  try {
    await pool.query("DELETE FROM notifications WHERE id = $1 AND type = 'status_report'", [req.params.id]);
    return res.json({ ok: true });
  } catch (err) {
    console.error('admin reports dismiss:', err.message);
    return res.status(500).json({ message: 'Could not dismiss report' });
  }
});

// --- Payment orders queue (manual transfer -> confirm -> auto-activate) ---
const { shape: shapePaymentOrder } = require('./payments');

router.get('/payments', async (req, res) => {
  try {
    const status = ['pending', 'submitted', 'confirmed', 'rejected'].includes(req.query.status) ? req.query.status : null;
    const { rows } = await pool.query(
      `SELECT po.*, u.name AS user_name, u.email AS user_email
         FROM payment_orders po JOIN users u ON u.id = po.user_id
        ${status ? 'WHERE po.status = $1' : ''}
        ORDER BY po.created_at DESC LIMIT 100`,
      status ? [status] : []
    );
    return res.json(rows.map((r) => ({ ...shapePaymentOrder(r), userName: r.user_name || '', userEmail: r.user_email || '' })));
  } catch (err) {
    console.error('admin payments list:', err.message);
    return res.status(500).json({ message: 'Could not load payments' });
  }
});

router.post('/payments/:id/decide', async (req, res) => {
  try {
    const decision = (req.body || {}).decision === 'confirmed' ? 'confirmed' : (req.body || {}).decision === 'rejected' ? 'rejected' : null;
    if (!decision) return res.status(400).json({ message: 'decision must be confirmed or rejected' });
    const { rows } = await pool.query('SELECT * FROM payment_orders WHERE id = $1', [req.params.id]);
    const order = rows[0];
    if (!order) return res.status(404).json({ message: 'Order not found' });
    if (order.status === 'confirmed' || order.status === 'rejected') {
      return res.status(409).json({ message: 'Order already decided' });
    }
    if (decision === 'confirmed') {
      if (order.purpose_type === 'subscription' && ['pro', 'office'].includes(order.plan)) {
        const base = order.plan === 'office' ? 'office' : 'pro';
        await pool.query(
          `UPDATE users SET subscription_plan = $1,
             subscription_until = GREATEST(COALESCE(subscription_until, now()), now()) + ($2 || ' days')::interval
            WHERE id = $3`,
          [base, String(order.days || 30), order.user_id]
        );
      }
      if (order.purpose_type === 'featured' && order.property_id) {
        await pool.query(
          `UPDATE properties SET featured_until = GREATEST(COALESCE(featured_until, now()), now()) + ($1 || ' days')::interval
            WHERE id = $2`,
          [String(order.days || 30), order.property_id]
        );
      }
    }
    const { rows: upd } = await pool.query(
      `UPDATE payment_orders SET status = $1, admin_note = $2, decided_at = now() WHERE id = $3 RETURNING *`,
      [decision, String((req.body || {}).note || '').slice(0, 300), req.params.id]
    );
    return res.json(shapePaymentOrder(upd[0]));
  } catch (err) {
    console.error('admin payments decide:', err.message);
    return res.status(500).json({ message: 'Could not decide payment' });
  }
});

module.exports = router;

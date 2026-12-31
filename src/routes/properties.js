const express = require('express');
const multer = require('multer');
const jwt = require('jsonwebtoken');
const pool = require('../db/pool');
const { requireAuth } = require('../auth');
const { publicLimiter } = require('../rateLimit');
const { pushToAdmins, pushToUser } = require('../push');

const JWT_SECRET = process.env.JWT_SECRET || 'dev-only-secret';

// Cached: does the DB have the moderation column yet (migrate8)?
let HAS_STATUS = null;
async function hasStatusCol() {
  if (HAS_STATUS === null) {
    try {
      const r = await pool.query(
        `SELECT 1 FROM information_schema.columns WHERE table_name = 'properties' AND column_name = 'status'`
      );
      HAS_STATUS = r.rows.length > 0;
    } catch {
      HAS_STATUS = false;
    }
  }
  return HAS_STATUS;
}

// Best-effort viewer id from an optional Bearer token (public routes stay
// public; owners just also see their own pending listings).
function viewerId(req) {
  try {
    const h = req.headers.authorization || '';
    const t = h.startsWith('Bearer ') ? h.slice(7) : null;
    if (!t) return null;
    const n = Number(jwt.verify(t, JWT_SECRET).id);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}
const { configured, uploadBuffer, uploadDataUrl } = require('../cloudinary');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 12 } });

// Same type mapping the app's filter screen uses.
const TYPE_MAP = {
  Apartments: 'Apartment',
  Condominiums: 'Condo',
  Condos: 'Condo',
  Houses: 'House',
  'Shop-houses': 'Shop',
  Shops: 'Shop',
  Warehouses: 'Warehouse',
  Villas: 'Villa',
  Offices: 'Office',
  Townhouses: 'Townhouse',
  Duplexes: 'Duplex',
  Penthouses: 'Penthouse',
  Studios: 'Studio',
  Chalets: 'Chalet',
  Farms: 'Farm',
  Land: 'Land',
};

// Approximate FX to SDG for price-range filtering only (never displayed).
// Compared magnitudes are orders apart, so rough rates filter correctly.
const FX_TO_SDG = { SDG: 1, USD: 2500, EGP: 50 };
const PRICE_SDG = `p.price * CASE p.currency WHEN 'USD' THEN ${FX_TO_SDG.USD} WHEN 'EGP' THEN ${FX_TO_SDG.EGP} ELSE 1 END`;

function shapeProperty(row) {
  return {
    id: row.id,
    title: row.title || '',
    titleAr: row.title_ar || '',
    location: row.location || '',
    locationAr: row.location_ar || '',
    description: row.description || '',
    descriptionAr: row.description_ar || '',
    price: Number(row.price) || 0,
    currency: row.currency || 'SDG',
    phone: row.phone || '',
    whatsapp: row.whatsapp || '',
    size: row.size || '',
    amenities: row.amenities || [],
    floor: row.floor || '',
    furnished: row.furnished || '',
    latitude: row.latitude ?? null,
    longitude: row.longitude ?? null,
    contactName: row.contact_name || '',
    email: row.email || '',
    listingType: row.listing_type || 'Rent',
    availability: ['available', 'rented', 'sold'].includes(row.availability) ? row.availability : 'available',
    lastConfirmedAt: row.last_confirmed_at || row.created_at || null,
    featured: !!(row.featured_until && new Date(row.featured_until) > new Date()),
    featuredUntil: row.featured_until || null,
    type: row.type || 'House',
    category: row.category || 'Residential',
    beds: Number(row.beds) || 0,
    baths: Number(row.baths) || 0,
    views: Number(row.views_count) || 0,
    leaseLength: row.lease_length ?? null,
    paymentFrequency: row.payment_frequency || '',
    image: (row.images && row.images[0]) || '',
    images: row.images || [],
    status: row.status || 'approved',
    owner: row.owner_id
      ? {
          id: row.owner_id,
          name: row.owner_name || '',
          avatar: row.owner_avatar || '',
          email: row.owner_email || '',
          role: row.owner_role || 'Landlord',
          officeName: row.owner_office_name || '',
          verified: Number(row.owner_verified) === 1,
        }
      : undefined,
    createdAt: row.created_at,
  };
}

const WITH_OWNER = `
  SELECT p.*,
         u.name AS owner_name, u.avatar AS owner_avatar,
         u.email AS owner_email, u.role AS owner_role,
         u.office_name AS owner_office_name, u.verified AS owner_verified
  FROM properties p LEFT JOIN users u ON u.id = p.owner_id`;

// GET /api/properties?q=&sort=&min=&max=&type=&beds=&baths=&cur=
// ?mine=1 returns the caller's own listings in any status (dashboard);
// everything else is approved-only.
router.get('/', publicLimiter, async (req, res) => {
  try {
    if (req.query.mine) {
      let uid = null;
      try {
        const h = req.headers.authorization || '';
        const t = h.startsWith('Bearer ') ? h.slice(7) : null;
        if (t) uid = Number(jwt.verify(t, JWT_SECRET).id);
      } catch {
        /* ignore */
      }
      if (!uid) return res.status(401).json({ message: 'Login required' });
      const { rows } = await pool.query(
        `${WITH_OWNER} WHERE p.owner_id = $1 ORDER BY p.id DESC LIMIT 200`,
        [uid]
      );
      return res.json(rows.map(shapeProperty));
    }
    const { q, sort, min, max, type, beds, baths, cur, listingType, owner } = req.query;
    // Pagination: default page stays 200 (existing callers unchanged);
    // clients that need the full catalog pass ?limit=500&offset=N.
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 1000);
    const offset = Math.min(Math.max(parseInt(req.query.offset, 10) || 0, 0), 100000);
    const conds = [];
    const vals = [];
    const add = (sql, v) => {
      vals.push(v);
      conds.push(sql.replace('?', `$${vals.length}`));
    };

    // Public "poster" page: all approved listings of one account.
    if (owner) add('p.owner_id = ?', Number(owner) || 0);

    if (listingType) add('p.listing_type = ?', String(listingType));

    const availability = req.query.availability;
    if (['available', 'rented', 'sold'].includes(availability)) add('p.availability = ?', availability);

    if (type) add('p.type = ?', TYPE_MAP[type] || type);
    if (beds && beds !== '5+') add('p.beds = ?', Number(beds));
    if (beds === '5+') conds.push('p.beds >= 5');
    if (baths && baths !== '5+') add('p.baths = ?', Number(baths));
    if (baths === '5+') conds.push('p.baths >= 5');
    // Compare in SDG so a USD/EGP price can't slip past an SDG range.
    const fRate = FX_TO_SDG[cur] || 1;
    if (min) add(`${PRICE_SDG} >= ?`, Number(min) * fRate);
    if (max) add(`${PRICE_SDG} <= ?`, Number(max) * fRate);
    if (q) {
      vals.push(`%${q}%`);
      const n = vals.length;
      conds.push(`(p.title ILIKE $${n} OR p.title_ar ILIKE $${n} OR p.location ILIKE $${n} OR p.location_ar ILIKE $${n} OR p.type ILIKE $${n})`);
    }

    // Default/recommended: featured (paid boost) first, then newest.
    let order = '(p.featured_until > now()) DESC, p.id DESC';
    if (sort === 'Lowest Price') order = 'p.price ASC';
    else if (sort === 'Highest Price') order = 'p.price DESC';

    // Moderation: public feeds are approved-only. Owners see their own
    // pending listings via ?mine=1 (dashboard) and the detail page.
    if (await hasStatusCol()) {
      conds.push(`p.status = 'approved'`);
    }

    const where = conds.length ? ` WHERE ${conds.join(' AND ')}` : '';
    const { rows: [countRow] } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM properties p${where}`,
      vals
    );
    res.set('X-Total-Count', String(countRow.n));
    vals.push(limit, offset);
    const n = vals.length;
    const { rows } = await pool.query(
      `${WITH_OWNER}${where} ORDER BY ${order} LIMIT $${n - 1} OFFSET $${n}`,
      vals
    );
    return res.json(rows.map(shapeProperty));
  } catch (err) {
    console.error('properties list:', err.message);
    return res.status(500).json({ message: 'Could not load properties' });
  }
});

// GET /api/properties/:id
router.get('/:id', publicLimiter, async (req, res) => {
  try {
    const { rows } = await pool.query(`${WITH_OWNER} WHERE p.id = $1`, [req.params.id]);
    if (!rows[0]) return res.status(404).json({ message: 'Property not found' });
    if ((await hasStatusCol())) {
      // Count one view for every successful open (best-effort; refreshes
      // included — the chip is a rough interest meter, not analytics).
      pool
        .query('UPDATE properties SET views_count = COALESCE(views_count, 0) + 1 WHERE id = $1', [
          req.params.id,
        ])
        .catch(() => {});
    }
    // Moderation: pending/rejected listings open only for their owner
    // (or an admin reviewing them).
    if ((await hasStatusCol()) && rows[0].status && rows[0].status !== 'approved') {
      let isAdmin = false;
      try {
        const h = req.headers.authorization || '';
        const t = h.startsWith('Bearer ') ? h.slice(7) : null;
        isAdmin = !!(t && jwt.verify(t, JWT_SECRET).admin === true);
      } catch {
        /* ignore */
      }
      const uid = viewerId(req);
      if (!isAdmin && (!uid || Number(rows[0].owner_id) !== uid)) {
        return res.status(404).json({ message: 'Property not found' });
      }
    }
    return res.json(shapeProperty(rows[0]));
  } catch (err) {
    console.error('property get:', err.message);
    return res.status(500).json({ message: 'Could not load property' });
  }
});

function pickBody(body = {}) {
  const num = (v) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : 0;
  };
  const toCoord = (v) => {
    if (v == null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const asArray = (v) => {
    if (Array.isArray(v)) return v;
    if (typeof v === 'string') {
      try {
        const parsed = JSON.parse(v);
        return Array.isArray(parsed) ? parsed : [v];
      } catch {
        return v ? [v] : [];
      }
    }
    return [];
  };
  return {
    title: body.title || '',
    titleAr: body.titleAr || body.title || '',
    location: body.location || '',
    locationAr: body.locationAr || body.location || '',
    description: body.description || '',
    descriptionAr: body.descriptionAr || body.description || '',
    price: Number(body.price) || 0,
    currency: body.currency || 'SDG',
    phone: body.phone || '',
    whatsapp: body.whatsapp || '',
    size: body.size != null ? String(body.size) : '',
    amenities: asArray(body.amenities),
    floor: body.floor != null ? String(body.floor).replace(/\D/g, '') : '',
    furnished: body.furnished === 'furnished' || body.furnished === 'unfurnished' ? body.furnished : '',
    latitude: toCoord(body.latitude),
    longitude: toCoord(body.longitude),
    contactName: body.contactName || body.contact_name || '',
    email: body.email || '',
    listingType: body.listingType || body.listing_type || 'Rent',
    category: body.category || 'Residential',
    propertyType: body.propertyType || body.type || 'House',
    beds: num(body.bedrooms ?? body.beds),
    baths: num(body.bathrooms ?? body.baths),
    leaseLength: num(body.leaseLength ?? body.lease_length),
    paymentFrequency: body.paymentFrequency || body.payment_frequency || '',
    status: ['pending', 'approved', 'rejected'].includes(body.status) ? body.status : undefined,
    availability: ['available', 'rented', 'sold'].includes(body.availability) ? body.availability : undefined,
  };
}

// Photos arrive as multipart `photos` (≤12). Data-URL strings in the JSON
// body are also accepted (offline-created drafts + the app photo picker).
async function resolveImages(req, body) {
  const urls = [];
  if (configured && req.files && req.files.length) {
    for (const f of req.files.slice(0, 12)) {
      // eslint-disable-next-line no-await-in-loop
      urls.push(await uploadBuffer(f.buffer));
    }
  }
  const fromBody = Array.isArray(body.photos) ? body.photos : [];
  for (const p of fromBody) {
    if (typeof p !== 'string' || !p) continue;
    if (p.startsWith('data:')) {
      if (!configured) continue;
      try {
        // eslint-disable-next-line no-await-in-loop
        urls.push(await uploadDataUrl(p));
      } catch (err) {
        console.error('photo upload:', err.message);
      }
    } else {
      urls.push(p);
    }
    if (urls.length >= 12) break;
  }
  return urls.slice(0, 12);
}

// The production DB was built by hand-run migrations, so any column may
// be missing. If Postgres complains about an undefined column, drop just
// that column and retry (bounded by the column count) instead of 500ing.
function dropMissing(cols, vals, err) {
  // Postgres says: column "X" of relation "Y" does not exist
  const m = err && err.message && err.message.match(/column "([^"]+)"/);
  if (!m || !cols.includes(m[1]) || cols.length <= 5) return null;
  console.error(`property write without missing column "${m[1]}":`, err.message);
  const i = cols.indexOf(m[1]);
  return [
    [...cols.slice(0, i), ...cols.slice(i + 1)],
    [...vals.slice(0, i), ...vals.slice(i + 1)],
  ];
}

async function insertProperty(cols, vals) {
  const ph = cols.map((_, i) => `$${i + 1}`).join(',');
  try {
    const { rows } = await pool.query(
      `INSERT INTO properties (${cols.join(', ')}) VALUES (${ph}) RETURNING id`,
      vals
    );
    return rows[0].id;
  } catch (err) {
    // Match on the message text (not err.code — poolers/drivers don't
    // always preserve it). The regex is specific to undefined columns.
    const retry = dropMissing(cols, vals, err);
    if (retry) return insertProperty(retry[0], retry[1]);
    throw err;
  }
}

async function updateProperty(id, pairs) {
  const set = pairs.map(([c], i) => `${c}=$${i + 1}`).join(', ');
  const vals = [...pairs.map(([, v]) => v), id];
  try {
    await pool.query(`UPDATE properties SET ${set} WHERE id=$${pairs.length + 1}`, vals);
  } catch (err) {
    const cols = pairs.map(([c]) => c);
    const retry = dropMissing(cols, vals.slice(0, -1), err);
    if (retry) {
      return updateProperty(
        id,
        retry[0].map((c, i) => [c, retry[1][i]])
      );
    }
    throw err;
  }
}

// POST /api/properties (multipart or JSON)
router.post('/', requireAuth, upload.array('photos', 12), async (req, res) => {
  try {
    const b = pickBody(req.body);
    const images = await resolveImages(req, req.body);
    const cols = [
      'owner_id', 'title', 'title_ar', 'location', 'location_ar', 'description',
      'description_ar', 'price', 'currency', 'phone', 'whatsapp', 'size',
      'amenities', 'floor', 'furnished', 'latitude', 'longitude', 'contact_name', 'email',
      'listing_type', 'type', 'beds', 'baths', 'images', 'status',
      'category', 'lease_length', 'payment_frequency', 'availability',
    ];
    const vals = [
      req.user.id, b.title, b.titleAr, b.location, b.locationAr, b.description,
      b.descriptionAr, b.price, b.currency, b.phone, b.whatsapp, b.size,
      JSON.stringify(b.amenities), b.floor, b.furnished, b.latitude, b.longitude, b.contactName, b.email, b.listingType,
      b.type, b.beds, b.baths, JSON.stringify(images), 'pending',
      b.category, b.leaseLength, b.paymentFrequency, b.availability || 'available',
    ];
    const id = await insertProperty(cols, vals);
    // Tell the owner their listing is under review (never fails the post).
    try {
      await pool.query(
        `INSERT INTO notifications (user_id, type, property_id, property_title, property_title_ar)
         VALUES ($1, 'pending', $2, $3, $4)`,
        [req.user.id, id, b.title, b.titleAr]
      );
    } catch (notifyErr) {
      console.error('pending notify:', notifyErr.message);
    }
    // Alert the Aqaree Admin app: a new listing is waiting for review.
    // Best-effort — a push failure must never fail the post.
    try {
      await pushToAdmins({
        title: 'إعلان جديد بانتظار المراجعة',
        body: `${b.title || b.titleAr || 'عقار جديد'}${req.user.email ? ` — ${req.user.email}` : ''}`,
        data: { propertyId: id, type: 'new-listing' },
      });
    } catch (adminPushErr) {
      console.error('new-listing admin push:', adminPushErr.message);
    }
    const { rows: full } = await pool.query(`${WITH_OWNER} WHERE p.id = $1`, [id]);
    return res.status(201).json(shapeProperty(full[0]));
  } catch (err) {
    console.error('property create:', err.message);
    return res.status(500).json({ message: 'Could not create listing' });
  }
});

// PUT /api/properties/:id — owner only
router.put('/:id', requireAuth, upload.array('photos', 12), async (req, res) => {
  try {
    const { rows: existing } = await pool.query('SELECT * FROM properties WHERE id = $1', [req.params.id]);
    if (!existing[0]) return res.status(404).json({ message: 'Property not found' });
    if (Number(existing[0].owner_id) !== Number(req.user.id)) {
      return res.status(403).json({ message: 'You can only edit your own listings' });
    }
    const b = pickBody(req.body);
    const uploaded = await resolveImages(req, req.body);
    const bodyPhotos = Array.isArray(req.body.photos) ? req.body.photos : [];
    // resolveImages already processed body photos (uploaded data-URLs to
    // Cloudinary, passed plain URLs through) — use it directly instead
    // of merging the raw body photos a second time.
    const images = uploaded.length || bodyPhotos.length ? uploaded : existing[0].images;
    const keepImages = Array.isArray(images) ? images : existing[0].images;

    await updateProperty(req.params.id, [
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
      ['category', b.category], ['lease_length', b.leaseLength], ['payment_frequency', b.paymentFrequency],
      ['images', JSON.stringify(keepImages)],
      ...(b.availability ? [['availability', b.availability]] : []),
    ]);
    const { rows: full } = await pool.query(`${WITH_OWNER} WHERE p.id = $1`, [req.params.id]);
    return res.json(shapeProperty(full[0]));
  } catch (err) {
    console.error('property update:', err.message);
    return res.status(500).json({ message: 'Could not update listing' });
  }
});

// PATCH /api/properties/:id/availability — owner marks the current state
// (available / rented / sold) without resending the whole listing.
router.patch('/:id/availability', requireAuth, async (req, res) => {
  try {
    const availability = req.body && req.body.availability;
    if (!['available', 'rented', 'sold'].includes(availability)) {
      return res.status(400).json({ message: 'Invalid availability' });
    }
    const { rows: existing } = await pool.query(
      'SELECT owner_id, title, title_ar, availability, status FROM properties WHERE id = $1',
      [req.params.id]
    );
    if (!existing[0]) return res.status(404).json({ message: 'Property not found' });
    if (Number(existing[0].owner_id) !== Number(req.user.id)) {
      return res.status(403).json({ message: 'You can only update your own listings' });
    }
    const prev = ['available', 'rented', 'sold'].includes(existing[0].availability) ? existing[0].availability : 'available';
    const pairs = [
      ['availability', availability],
      ['last_confirmed_at', new Date().toISOString()],
    ];
    // Confirming/reviving an expired listing puts it back on the market.
    if (existing[0].status === 'expired') pairs.push(['status', 'approved']);
    await updateProperty(req.params.id, pairs);
    // Status actually changed -> alert everyone who favorited it (not owner).
    if (prev !== availability) {
      try {
        const { rows: fans } = await pool.query(
          'SELECT DISTINCT user_id FROM favorites WHERE property_id = $1 AND user_id <> $2 LIMIT 200',
          [req.params.id, existing[0].owner_id]
        );
        const bodyAr = availability === 'rented' ? 'تم تأجير هذا العقار' : availability === 'sold' ? 'تم بيع هذا العقار' : 'أصبح هذا العقار متاحاً مجدداً';
        for (const fan of fans) {
          // eslint-disable-next-line no-await-in-loop
          await pool.query(
            `INSERT INTO notifications (user_id, type, property_id, property_title, property_title_ar, body)
             VALUES ($1, 'status_change', $2, $3, $4, $5)`,
            [fan.user_id, req.params.id, existing[0].title, existing[0].title_ar, availability]
          );
          // eslint-disable-next-line no-await-in-loop
          await pushToUser(fan.user_id, {
            title: 'Aqaree',
            body: bodyAr,
            data: { type: 'status_change', propertyId: String(req.params.id) },
          });
        }
      } catch (e) { console.error('availability fan-out:', e.message); }
    }
    const { rows: full } = await pool.query(`${WITH_OWNER} WHERE p.id = $1`, [req.params.id]);
    return res.json(shapeProperty(full[0]));
  } catch (err) {
    console.error('property availability:', err.message);
    return res.status(500).json({ message: 'Could not update listing status' });
  }
});

// POST /api/properties/:id/report — a viewer says "this is no longer
// available". Notifies the owner (once per reporter per week); repeated
// reports don't auto-hide the listing (owner/admin decides).
router.post('/:id/report', requireAuth, async (req, res) => {
  try {
    const { rows: existing } = await pool.query(
      'SELECT owner_id, title, title_ar FROM properties WHERE id = $1',
      [req.params.id]
    );
    if (!existing[0]) return res.status(404).json({ message: 'Property not found' });
    const ownerId = existing[0].owner_id;
    if (!ownerId || Number(ownerId) === Number(req.user.id)) {
      return res.status(403).json({ message: 'You cannot report your own listing' });
    }
    const { rows: dup } = await pool.query(
      `SELECT id FROM notifications
        WHERE user_id = $1 AND actor_id = $2 AND property_id = $3 AND type = 'status_report'
          AND created_at > now() - interval '7 days' LIMIT 1`,
      [ownerId, req.user.id, req.params.id]
    );
    if (dup.length) return res.json({ ok: true, duplicate: true });
    const { rows: me } = await pool.query('SELECT name FROM users WHERE id = $1', [req.user.id]);
    await pool.query(
      `INSERT INTO notifications (user_id, actor_id, actor_name, type, property_id, property_title, property_title_ar)
       VALUES ($1, $2, $3, 'status_report', $4, $5, $6)`,
      [ownerId, req.user.id, me[0]?.name || '', req.params.id, existing[0].title, existing[0].title_ar]
    );
    pushToUser(ownerId, {
      title: 'Aqaree',
      body: 'أبلغ أحد المشاهدين أن عقارك لم يعد متاحاً',
      data: { type: 'status_report', propertyId: String(req.params.id) },
    }).catch(() => {});
    return res.json({ ok: true });
  } catch (err) {
    console.error('property report:', err.message);
    return res.status(500).json({ message: 'Could not send report' });
  }
});

// DELETE /api/properties/:id — owner only. Dependents first so demo
// listings with favorites/notifications delete cleanly too.
router.delete('/:id', requireAuth, async (req, res) => {
  try {
    const { rows: existing } = await pool.query('SELECT owner_id FROM properties WHERE id = $1', [req.params.id]);
    if (!existing[0]) return res.status(404).json({ message: 'Property not found' });
    if (Number(existing[0].owner_id) !== Number(req.user.id)) {
      return res.status(403).json({ message: 'You can only delete your own listings' });
    }
    await deletePropertyCascade(req.params.id);
    return res.json({ ok: true });
  } catch (err) {
    console.error('property delete:', err.message);
    return res.status(500).json({ message: 'Could not delete listing' });
  }
});

async function deletePropertyCascade(id) {
  await pool.query('DELETE FROM favorites WHERE property_id = $1', [id]);
  await pool.query('DELETE FROM notifications WHERE property_id = $1', [id]);
  await pool.query('DELETE FROM properties WHERE id = $1', [id]);
}

module.exports = router;
// Shared with the admin panel (same write paths, no duplication).
module.exports.pickBody = pickBody;
module.exports.updateProperty = updateProperty;
module.exports.deletePropertyCascade = deletePropertyCascade;

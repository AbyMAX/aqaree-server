// Seeds the 120 realistic Sudan TEST properties (src/db/testProperties.json,
// mirrored in sohouse/web/src/data/demoCatalog.js) under 12 fictional test
// owners (test-owner-N@aqaree.test — no usable passwords, no mail is sent).
// Idempotent: if any test owner already has listings, nothing is inserted.
//
// Runs from scripts/seed-test-properties.js locally, or on server boot when
// SEED_TEST_PROPERTIES=1 is set in the environment (e.g. Render dashboard).
// Remove with:
//   DELETE FROM properties WHERE owner_id IN
//     (SELECT id FROM users WHERE email LIKE '%@aqaree.test');
const pool = require('./pool');
const testProperties = require('./testProperties.json');

async function ensureOwner(snapshot) {
  const email = `test-owner-${snapshot.id - 9000}@aqaree.test`;
  const { rows } = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
  if (rows.length) return rows[0].id;
  const { rows: created } = await pool.query(
    `INSERT INTO users (name, email, password_hash, role)
     VALUES ($1, $2, NULL, 'Landlord') RETURNING id`,
    [snapshot.name, email]
  );
  const id = created[0].id;
  // Office/verified/avatar columns come from later migrations; best-effort.
  try {
    await pool.query(
      'UPDATE users SET office_name = $1, verified = $2, avatar = $3 WHERE id = $4',
      [snapshot.officeName || '', snapshot.verified ? 1 : 0, snapshot.avatar || '', id]
    );
  } catch { /* columns absent on this DB — names still work */ }
  return id;
}

async function seedTestPropertiesIfEmpty() {
  const snapshots = [...new Map(testProperties.map((p) => [p.owner.id, p.owner])).values()];
  const ownerBySnapshot = new Map();
  for (const s of snapshots) {
    // eslint-disable-next-line no-await-in-loop
    ownerBySnapshot.set(s.id, await ensureOwner(s));
  }
  const ownerIds = [...ownerBySnapshot.values()];
  const { rows: [existing] } = await pool.query(
    'SELECT COUNT(*)::int AS n FROM properties WHERE owner_id = ANY($1)',
    [ownerIds]
  );
  if (existing.n > 0) {
    console.log(`[seed-test] test owners already have ${existing.n} properties — nothing inserted`);
    return 0;
  }
  const cols = [
    'owner_id', 'title', 'title_ar', 'location', 'location_ar', 'description',
    'description_ar', 'price', 'currency', 'phone', 'whatsapp', 'size',
    'amenities', 'floor', 'furnished', 'latitude', 'longitude', 'contact_name', 'email',
    'listing_type', 'type', 'beds', 'baths', 'images', 'status',
    'category', 'lease_length', 'payment_frequency',
  ];
  const ph = cols.map((_, i) => `$${i + 1}`).join(',');
  let inserted = 0;
  for (const p of testProperties) {
    // eslint-disable-next-line no-await-in-loop
    await pool.query(`INSERT INTO properties (${cols.join(', ')}) VALUES (${ph})`, [
      ownerBySnapshot.get(p.owner.id), p.title, p.titleAr, p.location, p.locationAr, p.description,
      p.descriptionAr, p.price, p.currency, p.phone, p.whatsapp, p.size,
      JSON.stringify(p.amenities || []), p.floor || '', p.furnished || '',
      p.latitude, p.longitude, p.contactName, p.email || '', p.listingType,
      p.type, p.beds, p.baths, JSON.stringify(p.images || []), 'approved',
      p.category, p.leaseLength, p.paymentFrequency || '',
    ]);
    inserted += 1;
  }
  console.log(`[seed-test] inserted ${inserted} properties under ${ownerIds.length} test owners`);
  return inserted;
}

module.exports = { seedTestPropertiesIfEmpty };

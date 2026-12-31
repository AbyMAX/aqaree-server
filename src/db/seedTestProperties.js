// Syncs the Sudan TEST catalog (src/db/testProperties.json — 5,050 records
// mirroring sohouse/web's demo catalog) into the properties table.
//
// Owners are 60 fictional test accounts (test-owner-N@aqaree.test, no usable
// passwords, no mail is sent) so profiles/photos look real in the app.
// Sync key: (phone, title_ar, location_ar) — unique across the dataset.
// Existing rows are UPDATED in place (photos/descriptions/prices follow the
// current JSON), missing rows are INSERTED. Re-running is always safe; this
// is how the catalog grew 120 → 5,050 without duplicates on the live DB.
//
// Runs from scripts/seed-test-properties.js locally, or on server boot when
// SEED_TEST_PROPERTIES=1 is set in the environment (e.g. Render dashboard).
// Remove all test data with:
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

const COLS = [
  'owner_id', 'title', 'title_ar', 'location', 'location_ar', 'description',
  'description_ar', 'price', 'currency', 'phone', 'whatsapp', 'size',
  'amenities', 'floor', 'furnished', 'latitude', 'longitude', 'contact_name', 'email',
  'listing_type', 'type', 'beds', 'baths', 'images', 'status',
  'category', 'lease_length', 'payment_frequency', 'availability', 'featured_until',
];

function valsFor(p, ownerId) {
  return [
    ownerId, p.title, p.titleAr, p.location, p.locationAr, p.description,
    p.descriptionAr, p.price, p.currency, p.phone, p.whatsapp, p.size,
    JSON.stringify(p.amenities || []), p.floor || '', p.furnished || '',
    p.latitude, p.longitude, p.contactName, p.email || '', p.listingType,
    p.type, p.beds, p.baths, JSON.stringify(p.images || []), 'approved',
    p.category, p.leaseLength, p.paymentFrequency || '', p.availability || 'available', p.featuredUntil || null,
  ];
}

async function seedTestPropertiesIfEmpty() {
  const snapshots = [...new Map(testProperties.map((p) => [p.owner.id, p.owner])).values()];
  const ownerBySnapshot = new Map();
  for (const s of snapshots) {
    // eslint-disable-next-line no-await-in-loop
    ownerBySnapshot.set(s.id, await ensureOwner(s));
  }

  // Existing test rows by sync key (only under test owners).
  const { rows: existing } = await pool.query(
    `SELECT p.id, p.phone, p.title_ar, p.location_ar FROM properties p
     JOIN users u ON u.id = p.owner_id WHERE u.email LIKE '%@aqaree.test'`
  );
  const byKey = new Map(existing.map((r) => [`${r.phone}|${r.title_ar}|${r.location_ar}`, r.id]));

  const insertPh = COLS.map((_, i) => `$${i + 1}`).join(',');
  const updateSet = COLS.filter((c) => c !== 'owner_id').map((c, i) => `${c}=$${i + 2}`).join(', ');
  let inserted = 0;
  let updated = 0;
  for (const p of testProperties) {
    const key = `${p.phone}|${p.titleAr}|${p.locationAr}`;
    const ownerId = ownerBySnapshot.get(p.owner.id);
    const vals = valsFor(p, ownerId);
    const hit = byKey.get(key);
    if (hit) {
      // eslint-disable-next-line no-await-in-loop
      await pool.query(`UPDATE properties SET ${updateSet} WHERE id = $1`, [hit, ...vals.slice(1)]);
      updated += 1;
    } else {
      // eslint-disable-next-line no-await-in-loop
      await pool.query(`INSERT INTO properties (${COLS.join(', ')}) VALUES (${insertPh})`, vals);
      inserted += 1;
    }
  }
  console.log(`[seed-test] synced catalog: ${inserted} inserted, ${updated} updated, ${testProperties.length} total`);
  return { inserted, updated };
}

module.exports = { seedTestPropertiesIfEmpty };

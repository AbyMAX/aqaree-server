// Listing lifecycle sweep — keeps the catalog fresh without IMAGES in the DB
// (all photos are URLs: user uploads live on Cloudinary, test data hotlinks),
// so "heavy" is about row count and stale visibility, not storage.
//
// Rules (by created_at, no schema change — status is free-text):
//   rent listings approved > 120 days  -> status 'expired' (hidden publicly:
//                                          list is approved-only, detail page
//                                          blocks non-approved for non-owners)
//   sell/land approved > 365 days      -> status 'expired'
//   expired rows created > 485 days ago -> hard DELETE (favorites and
//                                          notifications cascade on delete)
//
// Runs 60s after boot and then every 24h. Render's free tier sleeps, so the
// interval effectively means "on wake/boot" — good enough for staleness.
// Owners can revive a listing any time by editing it (update sets approved
// via the existing admin/owner flows) — expiration is visibility, not loss,
// until the purge horizon.
const pool = require('./pool');
const { pushToUser } = require('../push');

// Owner reminders: a listing still marked "available" whose owner hasn't
// confirmed anything for a while gets ONE reminder (deduped 40 days), then
// the expiry rules above quietly take over if ignored. Confirming = any
// availability PATCH (even to the same value) resets last_confirmed_at.
async function remindStaleOwners() {
  const { rows } = await pool.query(
    `SELECT p.id, p.owner_id, p.title, p.title_ar, p.listing_type
       FROM properties p
      WHERE p.status = 'approved'
        AND COALESCE(p.availability, 'available') = 'available'
        AND p.owner_id IS NOT NULL
        AND (
          (p.listing_type = 'Rent' AND COALESCE(p.last_confirmed_at, p.created_at) < now() - interval '45 days')
          OR (p.listing_type <> 'Rent' AND COALESCE(p.last_confirmed_at, p.created_at) < now() - interval '120 days')
        )
        AND NOT EXISTS (
          SELECT 1 FROM notifications n
           WHERE n.user_id = p.owner_id AND n.property_id = p.id AND n.type = 'status_reminder'
             AND n.created_at > now() - interval '40 days'
        )
      ORDER BY COALESCE(p.last_confirmed_at, p.created_at) ASC
      LIMIT 200`
  );
  if (!rows.length) return 0;
  const byOwner = new Map();
  for (const r of rows) {
    // eslint-disable-next-line no-await-in-loop
    await pool.query(
      `INSERT INTO notifications (user_id, type, property_id, property_title, property_title_ar)
       VALUES ($1, 'status_reminder', $2, $3, $4)`,
      [r.owner_id, r.id, r.title, r.title_ar]
    );
    byOwner.set(r.owner_id, (byOwner.get(r.owner_id) || 0) + 1);
  }
  for (const [ownerId, count] of byOwner) {
    pushToUser(ownerId, {
      title: 'Aqaree',
      body: count > 1
        ? `لديك ${count} عقارات بانتظار تأكيد توفرها`
        : 'أكّد أن عقارك ما زال متاحاً أو حدّث حالته',
      data: { type: 'status_reminder' },
    }).catch(() => {});
  }
  console.log(`[lifecycle] sent ${rows.length} status reminder(s) to ${byOwner.size} owner(s)`);
  return rows.length;
}

async function runLifecycleSweep() {
  try {
    await pool.query(
      `CREATE INDEX IF NOT EXISTS idx_properties_status_created
         ON properties (status, created_at DESC)`
    );
    // Only AVAILABLE listings go stale — rented/sold are concluded deals,
    // they stay visible (badged) until the purge horizon below.
    const expiredRent = await pool.query(
      `UPDATE properties SET status = 'expired'
        WHERE status = 'approved' AND listing_type = 'Rent'
          AND COALESCE(availability, 'available') = 'available'
          AND created_at < now() - interval '120 days'`
    );
    const expiredSell = await pool.query(
      `UPDATE properties SET status = 'expired'
        WHERE status = 'approved' AND listing_type <> 'Rent'
          AND COALESCE(availability, 'available') = 'available'
          AND created_at < now() - interval '365 days'`
    );
    const purged = await pool.query(
      `DELETE FROM properties
        WHERE status = 'expired' AND created_at < now() - interval '485 days'`
    );
    const reminded = await remindStaleOwners().catch(() => 0);
    const expired = (expiredRent.rowCount || 0) + (expiredSell.rowCount || 0);
    if (expired || purged.rowCount || reminded) {
      console.log(`[lifecycle] reminded ${reminded}, expired ${expired} stale listing(s), purged ${purged.rowCount || 0} ancient expired listing(s)`);
    }
    return { expired, purged: purged.rowCount || 0, reminded };
  } catch (e) {
    console.error('[lifecycle] sweep failed:', e.message);
    return { expired: 0, purged: 0 };
  }
}

function scheduleLifecycleSweep() {
  const t = setTimeout(() => { runLifecycleSweep(); }, 60 * 1000);
  if (t.unref) t.unref();
  const day = setInterval(() => { runLifecycleSweep(); }, 24 * 60 * 60 * 1000);
  if (day.unref) day.unref();
}

module.exports = { runLifecycleSweep, scheduleLifecycleSweep, remindStaleOwners };

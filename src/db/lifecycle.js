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
    const expired = (expiredRent.rowCount || 0) + (expiredSell.rowCount || 0);
    if (expired || purged.rowCount) {
      console.log(`[lifecycle] expired ${expired} stale listing(s), purged ${purged.rowCount || 0} ancient expired listing(s)`);
    }
    return { expired, purged: purged.rowCount || 0 };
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

module.exports = { runLifecycleSweep, scheduleLifecycleSweep };

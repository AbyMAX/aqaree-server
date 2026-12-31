-- Step: property current status (available / rented / sold).
-- Distinct from moderation `status` (pending/approved/rejected) and from
-- listing_type (Rent/Sell intent). Existing rows default to 'available'.
-- Also applied idempotently at boot in src/index.js.
ALTER TABLE properties ADD COLUMN IF NOT EXISTS availability TEXT NOT NULL DEFAULT 'available';

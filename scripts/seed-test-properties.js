// Seed the 120 Sudan test properties locally (needs a real DATABASE_URL in
// server/.env — copy it from the Neon console). On Render, instead set
// SEED_TEST_PROPERTIES=1 and redeploy; src/db/seed.js runs the same seeder.
// Idempotent. See src/db/seedTestProperties.js for removal SQL.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const pool = require('../src/db/pool');
const { seedTestPropertiesIfEmpty } = require('../src/db/seedTestProperties');

seedTestPropertiesIfEmpty()
  .catch((e) => { console.error('[seed-test] failed:', e.message); process.exitCode = 1; })
  .finally(() => pool.end());

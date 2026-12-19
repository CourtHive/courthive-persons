/* global console, process, require, __dirname */
/**
 * Idempotent migrations runner.
 *
 * Reads migrations/*.sql in lexical order and applies any that have not
 * already been recorded in the `schema_migrations` tracking table.
 * Designed to be safe to re-run; each migration runs inside a transaction
 * and is recorded only on success.
 *
 * Env: DATABASE_URL (postgres://...)
 *
 * Usage:
 *   pnpm migrate
 *   node scripts/migrate.cjs
 */
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

require('dotenv').config();

const MIGRATIONS_DIR = path.join(__dirname, '..', 'migrations');
const TRACKING_TABLE = 'schema_migrations';

async function ensureTrackingTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${TRACKING_TABLE} (
      filename text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

async function getApplied(client) {
  const { rows } = await client.query(`SELECT filename FROM ${TRACKING_TABLE}`);
  return new Set(rows.map((r) => r.filename));
}

function listMigrations() {
  if (!fs.existsSync(MIGRATIONS_DIR)) return [];
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
}

async function apply(client, filename) {
  const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, filename), 'utf8');
  console.log(`> applying ${filename}`);
  await client.query('BEGIN');
  try {
    await client.query(sql);
    await client.query(`INSERT INTO ${TRACKING_TABLE} (filename) VALUES ($1)`, [filename]);
    await client.query('COMMIT');
    console.log(`  ok ${filename}`);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(`  FAIL ${filename}: ${err.message}`);
    throw err;
  }
}

async function main() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error('migrate: DATABASE_URL is required');
    process.exit(1);
  }

  const client = new Client({ connectionString });
  await client.connect();
  try {
    await ensureTrackingTable(client);
    const applied = await getApplied(client);
    const migrations = listMigrations();
    let count = 0;
    for (const filename of migrations) {
      if (applied.has(filename)) continue;
      await apply(client, filename);
      count++;
    }
    if (count === 0) {
      console.log('migrate: no pending migrations');
    } else {
      console.log(`migrate: applied ${count} migration(s)`);
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

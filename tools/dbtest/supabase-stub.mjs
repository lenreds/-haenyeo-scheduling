// A local stand-in for the Supabase database, for testing migrations offline.
//
// Starts PGlite (Postgres compiled to WebAssembly — no server, no network, no
// real data), adds what Supabase provides around the schema (the anon /
// authenticated / service_role roles, their default table grants, and
// auth.jwt() / auth.uid() / auth.role() reading request.jwt.claims exactly as
// Supabase does), then applies supabase/migrations in order.
//
// PGlite isn't a dependency of the app. Install it anywhere and point PGLITE_DIR
// at that folder:
//   npm install --prefix <dir> @electric-sql/pglite
//   PGLITE_DIR=<dir> npm run dbtest
import { readFile, readdir } from "node:fs/promises";
import { pathToFileURL, fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
export const repo = path.resolve(here, "..", "..");

async function loadPGlite() {
  const dir = process.env.PGLITE_DIR;
  const base = dir ? pathToFileURL(path.join(dir, "node_modules", "@electric-sql", "pglite", "dist")).href + "/" : null;
  const core = await import(base ? base + "index.js" : "@electric-sql/pglite");
  const crypto = await import(base ? base + "contrib/pgcrypto.js" : "@electric-sql/pglite/contrib/pgcrypto");
  return { PGlite: core.PGlite, pgcrypto: crypto.pgcrypto };
}

const SUPABASE_PRELUDE = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;
  grant usage on schema public to anon, authenticated, service_role;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
  alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;

  create schema auth;
  grant usage on schema auth to anon, authenticated, service_role;
  create function auth.jwt() returns jsonb language sql stable as $$
    select coalesce(nullif(current_setting('request.jwt.claim', true), ''),
                    nullif(current_setting('request.jwt.claims', true), ''))::jsonb
  $$;
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(auth.jwt() ->> 'sub', '')::uuid
  $$;
  create function auth.role() returns text language sql stable as $$
    select auth.jwt() ->> 'role'
  $$;
  grant execute on all functions in schema auth to anon, authenticated, service_role;
  create extension if not exists pgcrypto;

  -- pg_cron isn't in PGlite: the same three functions, recording what was scheduled.
  create schema cron;
  create table cron.job (jobid serial primary key, jobname text unique, schedule text, command text, active boolean default true);
  create table cron.job_run_details (jobid int, status text, return_message text, start_time timestamptz, end_time timestamptz);
  create function cron.schedule(text, text, text) returns bigint language sql as $$
    insert into cron.job (jobname, schedule, command) values ($1, $2, $3)
    on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command returning jobid
  $$;
  create function cron.unschedule(text) returns boolean language sql as $$ delete from cron.job where jobname = $1 returning true $$;
`;

// Same as asUser, but what fn did is kept (for flows of several calls).
export async function asUserKeep(db, claims, fn) {
  await db.exec("begin");
  try {
    await db.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
    await db.exec("set local role authenticated");
    const out = await fn();
    await db.exec("commit");
    return out;
  } catch (e) {
    await db.exec("rollback");
    throw e;
  }
}

export async function listMigrations() {
  const dir = path.join(repo, "supabase", "migrations");
  return (await readdir(dir)).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
}

export async function readRepo(rel) {
  return readFile(path.join(repo, rel), "utf8");
}

// Fresh database with the Supabase prelude. `upTo` = last migration number to
// apply (inclusive); `between` = callback(db, number) run before each one, so a
// test can put data in place at the point the live database had it. `change` = (file, sql)
// -> sql, to break one rule on purpose and see a test catch it.
export async function freshDb({ upTo = 9999, between, change } = {}) {
  const { PGlite, pgcrypto } = await loadPGlite();
  const db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(SUPABASE_PRELUDE);
  for (const f of await listMigrations()) {
    const n = Number(f.slice(0, 4));
    if (n > upTo) break;
    if (between) await between(db, n);
    try {
      const sql = await readRepo(path.join("supabase", "migrations", f));
      await db.exec(change ? change(f, sql) : sql);
    } catch (e) {
      throw new Error(`migration ${f} failed: ${e.message}`);
    }
  }
  return db;
}

export async function applyMigration(db, file) {
  await db.exec(await readRepo(path.join("supabase", "migrations", file)));
}

// Run fn as a signed-in Supabase user with these JWT claims, inside a
// transaction that is always rolled back. Returns fn's result, or throws its error.
export async function asUser(db, claims, fn) {
  await db.exec("begin");
  try {
    await db.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
    await db.exec("set local role authenticated");
    return await fn();
  } finally {
    await db.exec("rollback");
  }
}

export const MANAGER = { role: "authenticated", sub: "11111111-1111-1111-1111-111111111111", email: "manager@example.test", app_metadata: { provider: "email" } };
export const TABLET = { role: "authenticated", sub: "22222222-2222-2222-2222-222222222222", email: "tablet@example.test", app_metadata: { provider: "email", role: "tablet" } };

// The live setup after the step-2 run order (22 Dec 2026), for the punch-rule tests and
// the local tablet preview (tools/clockdev). Names are the app's display names only.
import { freshDb, readRepo } from "./supabase-stub.mjs";

export const WEEK = "2026-12-21"; // a Monday
export const PEOPLE = [
  ["Freddy", "BOH", 0], ["Temo", "BOH", 1], ["Hector", "BOH", 2],
  ["Jenny", "Kitchen", 0], ["Kelvin", "Kitchen", 1], ["Jason", "Kitchen", 2], ["Charles", "Kitchen", 3],
  ["Jon", "Management", 0], ["Len", "Management", 1],
];
const GK = { BOH: "boh", Kitchen: "kitchen", Management: "management" };

// Mon..Sun per person. Station shifts (KITCHEN_HOT …) have no start time, as live.
export const SHIFTS = {
  Freddy: ["MID_12_8", "MID_12_8", "OFF", "MID_12_8", "BOH_2PMCL", "MID_12_8", "OFF"],
  Temo: ["OFF", "BOH_STD", "BOH_STD", "BOH_STD", "BOH_STD", "BOH_RO", "BOH_STD"],
  Hector: ["BOH_STD", "BOH_STD", "BOH_STD", "OFF", "BOH_STD", "BOH_STD", "BOH_STD"],
  Jenny: ["KITCHEN", "KITCHEN", "KITCHEN", "KITCHEN", "KITCHEN", "OFF", "OFF"],
  Kelvin: ["KITCHEN_3PMHOT", "KITCHEN_3PMHOT", "KITCHEN_3PMHOT", "OFF", "KITCHEN_3PMHOT", "KITCHEN_3PMHOT", "OFF"],
  Jason: ["OFF", "KITCHEN_HOT", "KITCHEN_HOT", "KITCHEN_HOT", "OFF", "KITCHEN_HOT", "KITCHEN_HOT"],
  Charles: ["OFF", "OFF", "KITCHEN_3PMCOLD", "KITCHEN_3PMCOLD", "KITCHEN_3PMCOLD", "KITCHEN_3PMCOLD", "KITCHEN_3PMCOLD"],
  Jon: ["FM", "FM", "FM", "FM", "FM", "OFF", "OFF"],
  Len: ["OFF", "FM", "OFF", "FM", "FM", "FM", "FM"],
};

export async function setNow(db, local) {
  await db.exec(`create or replace function public.clock_now() returns timestamptz language sql stable as $$
    select ('${local}'::timestamp at time zone 'America/New_York') $$;`);
}

export async function saveWeek(db, week, shifts = SHIFTS) {
  for (const [name, role, slot] of PEOPLE) {
    for (let i = 0; i < 7; i++) {
      await db.query(`insert into weekly_placeholder_schedules (week_start, group_key, slot_index, slot_name, weekday, shift_type)
        values ($1, $2, $3, $4, $5, $6) on conflict (week_start, group_key, slot_index, weekday) do update set shift_type = excluded.shift_type`,
        [week, GK[role], slot, name, (i + 1) % 7, shifts[name][i]]);
    }
  }
}

export async function liveAfterStep2({ upTo = 36, change } = {}) {
  const db = await freshDb({
    upTo,
    change,
    between: async (d, n) => {
      if (n === 2) await d.exec(await readRepo("supabase/seed.sql"));
      if (n !== 31) return;
      await d.exec(`delete from staff_roles where role in ('BOH','Kitchen','Management');
                    delete from staff where name in ('Hector','Ajuma','Oryan');
                    delete from placeholder_schedule; delete from weekly_placeholder_schedules;`);
      for (const [name, role, pos] of PEOPLE) {
        await d.query("insert into staff (name, role, section) values ($1, $2, $2) on conflict (name) do update set role = excluded.role, section = excluded.section", [name, role]);
        await d.query("insert into staff_roles (staff_id, role, is_primary, sort_order) select id, $2::text, true, $3::smallint from staff where name = $1", [name, role, pos]);
      }
      await d.exec(`insert into role_shift_options (role, code, label, sort_order, is_off) values
        ('BOH','BOH_2PMCL','2pm-CL',5,false), ('BOH','BOH_RO','RO',6,true), ('BOH','BOH_GRILL','Grill',7,false),
        ('Kitchen','KITCHEN_3PMHOT','3pm Hot',5,false), ('Kitchen','KITCHEN_3PMCOLD','3pm Cold',6,false), ('Kitchen','KITCHEN_HOT','Hot',7,false)
        on conflict (role, code) do nothing;`);
    },
  });
  await db.exec(await readRepo("supabase/fixes/2026-12-21_shift_start_times.sql"));
  await db.exec(`insert into staff_clock (staff_id, on_clock, no_early_limit)
    select id, name not in ('Jenny','Jon','Len'), name = 'Hector' from staff where name in ('Jenny','Jon','Len','Hector');`);
  await saveWeek(db, WEEK);
  return db;
}

/* ---- helpers for tests that share one database ---- */

// Everything fn does is rolled back, so tests can't affect each other.
export async function sandbox(db, fn) {
  await db.exec("begin");
  try { return await fn(); } finally { await db.exec("rollback"); }
}

// Run fn as a signed-in account inside the current transaction, keeping what it did. An
// error undoes only fn (as a failed request would) and is thrown.
export async function as(db, claims, fn) {
  await db.exec("savepoint call");
  try {
    await db.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
    await db.exec(`set local role ${claims.role}`);
    const out = await fn();
    await db.exec("reset role");
    await db.query("select set_config('request.jwt.claims', '', true)");
    await db.exec("release savepoint call");
    return out;
  } catch (e) {
    await db.exec("rollback to savepoint call");
    throw e;
  }
}

export const one = async (db, sql, params) => Object.values((await db.query(sql, params)).rows[0] || {})[0];
export const idOf = (db, name) => one(db, "select id from staff where name = $1", [name]);
// "3:58:07 PM" style, New York, for readable asserts
export const nyc = (t) => new Date(t).toLocaleString("en-US", { timeZone: "America/New_York", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" }).replace(/\u202f/g, " ");

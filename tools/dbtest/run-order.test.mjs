// Clock-In round 1, step 2: a rehearsal of the run order on the live setup of 21 Dec 2026
// (grid positions with ties and gaps, leftover shifts in rows past the end of the roster,
// older weeks saved under people who have since been deleted).
//
//   positions file -> Hector on the Staff tab (either order) -> 0031 … 0034 -> start times
//
//   PGLITE_DIR=<folder with @electric-sql/pglite installed> npm run dbtest
import test from "node:test";
import assert from "node:assert/strict";
import { freshDb, applyMigration, readRepo } from "./supabase-stub.mjs";
import { compareRosterEntries } from "../../src/lib/rosterOrder.js";

const POSITIONS = "supabase/fixes/2026-12-22_grid_positions.sql";
const START_TIMES = "supabase/fixes/2026-12-21_shift_start_times.sql";
const MIGRATIONS = ["0031_staff_clock_fields.sql", "0032_boh_slot_staff_ids.sql", "0033_time_punches.sql", "0034_tablet_login.sql"];
const LIVE = [
  ["Freddy", "BOH", 2], ["Temo", "BOH", 2],
  ["Jenny", "Kitchen", 0], ["Kelvin", "Kitchen", 2], ["Jason", "Kitchen", 3], ["Charles", "Kitchen", 5],
  ["Jon", "Management", 0], ["Len", "Management", 1],
];

const addToGrid = async (db, name, role, pos) => {
  await db.query("insert into staff (name, role, section) values ($1, $2, $2) on conflict (name) do nothing", [name, role]);
  await db.query(`insert into staff_roles (staff_id, role, is_primary, sort_order) select id, $2::text, true, $3::smallint from staff where name = $1`, [name, role, pos]);
};

// A week as the app saved it: `names` in their rows, then rows with no name holding leftover shifts.
const addWeek = async (db, mondayOffsetWeeks, gk, names, rows, code) => {
  for (let slot = 0; slot < rows; slot++) for (let wd = 0; wd < 7; wd++) {
    await db.query(`insert into weekly_placeholder_schedules (week_start, group_key, slot_index, slot_name, weekday, shift_type)
      values (date_trunc('week', now() at time zone 'America/New_York')::date + $1::int * 7, $2, $3, $4, $5, $6)`,
      [mondayOffsetWeeks, gk, slot, names[slot] || "", wd, wd < 4 ? code : "OFF"]);
  }
};

async function liveLike() {
  const db = await freshDb({ upTo: 30, between: async (d, n) => { if (n === 2) await d.exec(await readRepo("supabase/seed.sql")); } });
  await db.exec(`delete from staff_roles where role in ('BOH','Kitchen','Management');
                 delete from staff where name in ('Hector','Ajuma','Oryan');`);
  for (const [name, role, pos] of LIVE) await addToGrid(db, name, role, pos);
  await addWeek(db, -8, "boh", ["Hector", "Temo", "Freddy"], 4, "BOH_STD");        // before the deletions
  await addWeek(db, -8, "kitchen", ["Jenny", "Ajuma", "Kelvin", "Jason", "Charles"], 8, "KITCHEN");
  for (const w of [-2, 0, 1]) {
    await addWeek(db, w, "boh", ["Freddy", "Temo"], 4, "BOH_STD");
    await addWeek(db, w, "kitchen", ["Jenny", "Kelvin", "Jason", "Charles"], 8, "KITCHEN");
    await addWeek(db, w, "management", ["Jon", "Len"], 2, "FM");
  }
  return db;
}

// The grid as the app draws it (its own comparator).
const onScreen = async (db, role) => (await db.query(
  "select s.name, r.sort_order as sort from staff_roles r join staff s on s.id = r.staff_id where r.role = $1", [role]))
  .rows.sort(compareRosterEntries).map((r) => r.name);

// What the Staff tab saves for a NEW person: position = rows on screen.
const addHectorOnStaffTab = async (db, typed = "Hector") => addToGrid(db, typed, "BOH", (await onScreen(db, "BOH")).length);

const whoHas = async (db, gk, slot, week) => (await db.query(`
  select distinct coalesce(s.name, '(nobody)') as name from weekly_placeholder_schedules w left join staff s on s.id = w.staff_id
   where w.group_key = $1 and w.slot_index = $2
     and w.week_start = date_trunc('week', now() at time zone 'America/New_York')::date + $3::int * 7`, [gk, slot, week])).rows.map((r) => r.name);

test("why the positions file is needed: adding Hector today puts him above Temo", async () => {
  const db = await liveLike();
  assert.deepEqual(await onScreen(db, "BOH"), ["Freddy", "Temo"]);
  await addHectorOnStaffTab(db);
  assert.deepEqual(await onScreen(db, "BOH"), ["Freddy", "Hector", "Temo"]);
});

for (const hectorFirst of [true, false]) {
  test(`run order, Hector added ${hectorFirst ? "BEFORE" : "AFTER"} the positions file`, async () => {
    const db = await liveLike();
    if (hectorFirst) await addHectorOnStaffTab(db);
    await db.exec(await readRepo(POSITIONS));
    if (!hectorFirst) await addHectorOnStaffTab(db);
    await db.exec(await readRepo(POSITIONS)); // again: changes nothing

    assert.deepEqual(await onScreen(db, "BOH"), ["Freddy", "Temo", "Hector"]);
    assert.deepEqual(await onScreen(db, "Kitchen"), ["Jenny", "Kelvin", "Jason", "Charles"]);
    assert.deepEqual(await onScreen(db, "Management"), ["Jon", "Len"]);
    const pos = await db.query("select role, array_agg(sort_order::int order by sort_order) p from staff_roles where role in ('BOH','Kitchen','Management') group by role order by role");
    assert.deepEqual(pos.rows.map((r) => r.p), [[0, 1, 2], [0, 1, 2, 3], [0, 1]]);

    for (const f of MIGRATIONS) await applyMigration(db, f);
    await db.exec(await readRepo(START_TIMES));

    for (const w of [0, 1]) {
      assert.deepEqual(await whoHas(db, "boh", 0, w), ["Freddy"]);
      assert.deepEqual(await whoHas(db, "boh", 1, w), ["Temo"]);
      assert.deepEqual(await whoHas(db, "boh", 2, w), ["Hector"], "his row's leftover shifts show under him, so they carry him");
      assert.deepEqual(await whoHas(db, "boh", 3, w), ["(nobody)"]);
      assert.deepEqual(await whoHas(db, "kitchen", 1, w), ["Kelvin"]);
      assert.deepEqual(await whoHas(db, "kitchen", 3, w), ["Charles"]);
      assert.deepEqual(await whoHas(db, "kitchen", 5, w), ["(nobody)"]);
    }
    // the past: Hector isn't credited with weeks when nobody had that row, and nobody
    // inherits a deleted person's weeks
    assert.deepEqual(await whoHas(db, "boh", 2, -2), ["(nobody)"]);
    assert.deepEqual(await whoHas(db, "boh", 0, -8), ["(nobody)"]);
    assert.deepEqual(await whoHas(db, "boh", 1, -8), ["Temo"]);
    assert.deepEqual(await whoHas(db, "kitchen", 1, -8), ["(nobody)"]);
  });
}

test('Hector saved as "hector" (22 Dec): the file corrects the name, keeps his record, and the run order works', async () => {
  const db = await liveLike();
  await addHectorOnStaffTab(db, "hector");
  const id = (await db.query("select id from staff where name = 'hector'")).rows[0].id;
  // a shift changed in his row since then, in this week and in a locked one
  await db.exec(`update weekly_placeholder_schedules set slot_name = 'hector', shift_type = 'MID_12_8'
                   where group_key = 'boh' and slot_index = 2 and weekday = 0 and week_start >= date_trunc('week', now() at time zone 'America/New_York')::date;
                 insert into schedule_weeks (week_start, section, locked, locked_at)
                   values (date_trunc('week', now() at time zone 'America/New_York')::date + 7, 'BOHKITCHEN', true, now());`);
  const rest = async () => JSON.stringify([
    (await db.query("select id, week_start, group_key, slot_index, weekday, shift_type, updated_at from weekly_placeholder_schedules order by id")).rows,
    (await db.query("select id, slot_name from weekly_placeholder_schedules where slot_name <> 'hector' and slot_name <> 'Hector' order by id")).rows,
    (await db.query("select id, role, section, active, created_at from staff order by id")).rows,
    (await db.query("select name from staff where lower(name) <> 'hector' order by name")).rows,
  ]);
  const before = await rest();
  await db.exec(await readRepo(POSITIONS));
  await db.exec(await readRepo(POSITIONS)); // again: changes nothing
  assert.equal(await rest(), before);
  assert.deepEqual((await db.query("select id, name from staff where lower(name) = 'hector'")).rows, [{ id, name: "Hector" }]);
  assert.deepEqual(await onScreen(db, "BOH"), ["Freddy", "Temo", "Hector"]);
  for (const f of MIGRATIONS) await applyMigration(db, f);
  for (const w of [0, 1]) {
    assert.deepEqual(await whoHas(db, "boh", 1, w), ["Temo"]);
    assert.deepEqual(await whoHas(db, "boh", 2, w), ["Hector"]);
  }
});

test("the positions file keeps the wrong name if it has to refuse, and refuses two Hectors", async () => {
  const db = await liveLike();
  await addHectorOnStaffTab(db, "hector");
  const state = async () => JSON.stringify([
    (await db.query("select id, name from staff order by id")).rows,
    (await db.query("select id, sort_order from staff_roles order by id")).rows,
    (await db.query("select id, slot_name from weekly_placeholder_schedules order by id")).rows]);
  // his name got saved on Temo's row
  await db.exec(`update weekly_placeholder_schedules set slot_name = 'hector' where group_key = 'boh' and slot_index = 1 and weekday = 0
                   and week_start = date_trunc('week', now() at time zone 'America/New_York')::date`);
  let before = await state();
  await assert.rejects(db.exec(await readRepo(POSITIONS)), /Nothing changed.*boh row 2 was saved as Hector/);
  assert.equal(await state(), before, "all of it or none of it");
  await db.exec("update weekly_placeholder_schedules set slot_name = 'Temo' where slot_name = 'hector'");
  await addToGrid(db, "Hector", "BOH", 3);
  before = await state();
  await assert.rejects(db.exec(await readRepo(POSITIONS)), /Nothing changed.*more than one Hector/);
  assert.equal(await state(), before);
});

test("the positions file touches nothing but the positions", async () => {
  const db = await liveLike();
  const all = async () => JSON.stringify([
    (await db.query("select * from weekly_placeholder_schedules order by id")).rows,
    (await db.query("select * from placeholder_schedule order by id")).rows,
    (await db.query("select * from staff order by id")).rows,
    (await db.query("select id, staff_id, role, is_primary from staff_roles order by id")).rows,
    (await db.query("select id, sort_order from staff_roles where role not in ('BOH','Kitchen','Management') order by id")).rows,
  ]);
  const before = await all();
  await db.exec(await readRepo(POSITIONS));
  assert.equal(await all(), before);
});

test("the positions file refuses when the grids aren't what it expects, and changes nothing", async () => {
  const db = await liveLike();
  const positions = async () => JSON.stringify((await db.query("select id, sort_order from staff_roles order by id")).rows);

  await addToGrid(db, "Newcomer", "Kitchen", 4);
  let before = await positions();
  await assert.rejects(db.exec(await readRepo(POSITIONS)), /Nothing changed.*Newcomer \(Kitchen\)/);
  assert.equal(await positions(), before);
  await db.exec("delete from staff where name = 'Newcomer'");

  // someone saved a shift while Hector was showing in Temo's row
  await addHectorOnStaffTab(db);
  await db.exec(`update weekly_placeholder_schedules set slot_name = 'Hector' where group_key = 'boh' and slot_index = 1 and weekday = 0
                   and week_start = date_trunc('week', now() at time zone 'America/New_York')::date`);
  before = await positions();
  await assert.rejects(db.exec(await readRepo(POSITIONS)), /Nothing changed.*boh row 2 was saved as Hector/);
  assert.equal(await positions(), before);
});

// Clock-In round 1, step 2: migrations 0031–0034 on a local Postgres (PGlite).
//
// Builds today's schema from 0001–0030 (+ supabase/seed.sql), puts BOH / Kitchen
// weeks in place the way the app writes them (one week locked), then applies
// 0031–0034 and checks:
//   - nothing that exists today changes: shifts, names, timestamps, locks, the
//     app's own writes (as a signed-in manager)
//   - the staff-ID backfill, and the fill-on-write for every app copy
//   - the punch tables' rules (no direct writes, one open punch, audit-only edits)
//   - the tablet login sees and changes nothing, managers keep everything
//
//   PGLITE_DIR=<folder with @electric-sql/pglite installed> npm run dbtest
import test from "node:test";
import assert from "node:assert/strict";
import { freshDb, applyMigration, asUser, readRepo, MANAGER, TABLET } from "./supabase-stub.mjs";
import { compareRosterEntries } from "../../src/lib/rosterOrder.js";

const LOCKED_WEEK = "2026-12-14";
const OPEN_WEEK = "2026-12-21";
const GROUP_ROLE = { boh: "BOH", kitchen: "Kitchen", management: "Management" };

// The roster exactly as the app builds it: staff_roles rows by sort_order, sorted with
// the app's own comparator (src/lib/rosterOrder.js), by role.
async function appRoster(db) {
  const { rows } = await db.query(`
    select r.role, s.name, s.id, r.sort_order from staff_roles r join staff s on s.id = r.staff_id
     where r.role in ('BOH','Kitchen','Management') order by r.sort_order`);
  const out = { boh: [], kitchen: [], management: [] };
  for (const [gk, role] of Object.entries(GROUP_ROLE)) {
    out[gk] = rows.filter((r) => r.role === role)
      .map((r) => ({ ...r, sort: r.sort_order }))
      .sort(compareRosterEntries);
  }
  return out;
}

// The commented checks under "-- Checks" in a migration: { "1": [chunk, …], … }, each
// chunk one run of "--        "-indented SQL (a chunk may hold several statements).
async function checkBlocks(file) {
  const text = await readRepo(`supabase/migrations/${file}`);
  const tail = text.slice(text.search(/^-- Checks/m));
  const blocks = {};
  for (const part of tail.split(/^--   (?=\d\)\s)/m).slice(1)) {
    const n = part.match(/^(\d)\)/)[1];
    const chunks = [];
    let cur = [];
    for (const line of part.split("\n")) {
      if (/^--\s{8}/.test(line)) cur.push(line.replace(/^--\s{8}/, ""));
      else if (cur.length) { chunks.push(cur.join("\n")); cur = []; }
    }
    if (cur.length) chunks.push(cur.join("\n"));
    blocks[n] = chunks;
  }
  return blocks;
}
const lastRows = (results) => [...results].reverse().find((r) => r.fields && r.fields.length)?.rows || [];

// What the app writes when a week is first touched (seedWeeklyPlaceholders):
// every slot x 7 days, slot_name = the roster name at that index.
async function seedWeeks(db) {
  const roster = await appRoster(db);
  for (const week of [LOCKED_WEEK, OPEN_WEEK]) {
    for (const [gk, people] of Object.entries(roster)) {
      for (let slot = 0; slot < people.length; slot++) {
        for (let wd = 0; wd < 7; wd++) {
          const code = gk === "management" ? (wd % 2 ? "FM" : "OFF") : wd === 1 ? "OFF" : gk === "boh" ? "BOH_STD" : "MID_12_8";
          await db.query(
            `insert into weekly_placeholder_schedules (week_start, group_key, slot_index, slot_name, weekday, shift_type, updated_at)
             values ($1, $2, $3, $4, $5, $6, '2026-12-01T10:00:00Z')`,
            [week, gk, slot, people[slot].name, wd, code]
          );
        }
      }
    }
  }
  // A slot that changed hands: the stored name is not who the roster puts there now.
  await db.query(`update weekly_placeholder_schedules set slot_name = 'Robert'
                   where week_start = $1 and group_key = 'boh' and slot_index = 3`, [LOCKED_WEEK]);
  // A cell past the end of the kitchen roster (left over from an older roster).
  await db.query(`insert into weekly_placeholder_schedules (week_start, group_key, slot_index, slot_name, weekday, shift_type)
                  values ($1, 'kitchen', 9, 'Ghost', 0, 'OFF')`, [OPEN_WEEK]);
  // Cells with no stored name (past the end of the roster when written) in a row someone
  // has now: one week long gone, one far ahead.
  await db.query(`insert into weekly_placeholder_schedules (week_start, group_key, slot_index, slot_name, weekday, shift_type)
                  values ('2020-01-06', 'boh', 0, '', 0, 'BOH_STD'), ('2099-01-05', 'boh', 0, '', 0, 'BOH_STD')`);
  // Lock BOH & Kitchen for the first week (as the Set Schedule lock does).
  await db.query(`insert into schedule_weeks (week_start, section, locked, locked_at) values ($1, 'BOHKITCHEN', true, now())`, [LOCKED_WEEK]);
}

async function snapshot(db) {
  const { rows } = await db.query(`
    select week_start::text, group_key, slot_index, weekday, slot_name, shift_type, updated_at::text, created_at::text
      from weekly_placeholder_schedules order by 1, 2, 3, 4`);
  const tmpl = await db.query(`select group_key, slot_index, weekday, shift_type from placeholder_schedule order by 1, 2, 3`);
  return JSON.stringify({ weeks: rows, template: tmpl.rows });
}

let db;
let before; // weekly + template cells before 0031–0034
let roster;

test.before(async () => {
  db = await freshDb({
    upTo: 30,
    between: async (d, n) => {
      if (n === 2) await d.exec(await readRepo("supabase/seed.sql"));
    },
  });
  // The live tie (21 Dec): Freddy and Temo share BOH sort_order 2, and Temo's record is
  // older — so a tie broken by creation date would put Temo first, while the app (by
  // name) shows Freddy first.
  await db.exec(`
    update staff set created_at = '2026-07-10' where name = 'Temo';
    update staff set created_at = '2026-09-22' where name = 'Freddy';
    update staff_roles set sort_order = 2 where role = 'BOH' and staff_id = (select id from staff where name = 'Freddy');`);
  await seedWeeks(db);
  roster = await appRoster(db);
  before = await snapshot(db);
  for (const f of ["0031_staff_clock_fields.sql", "0032_boh_slot_staff_ids.sql", "0033_time_punches.sql", "0034_tablet_login.sql"]) {
    // CONTROL=no0034 leaves the tablet login unrestricted: the 0034 tests must then FAIL,
    // which proves they can see a tablet that reads or writes anything.
    if (process.env.CONTROL === "no0034" && f.startsWith("0034")) {
      await db.exec("create or replace function public.is_tablet() returns boolean language sql stable as $$ select coalesce((auth.jwt() -> 'app_metadata' ->> 'role') = 'tablet', false) $$;");
      continue;
    }
    // CONTROL=refill makes 0032's fill trigger re-fill cells emptied by a staff delete
    // (the first draft's behavior): the staff-delete test must then FAIL.
    if (process.env.CONTROL === "refill" && f.startsWith("0032")) {
      const sql = (await readRepo(`supabase/migrations/${f}`))
        .replace("if new.staff_id is null and (tg_op = 'INSERT' or old.staff_id is null) then", "if new.staff_id is null then");
      await db.exec(sql);
      continue;
    }
    // CONTROL=createdat breaks roster ties by creation date (the first draft): the BOH
    // cells must then come out wrong.
    if (process.env.CONTROL === "createdat" && f.startsWith("0032")) {
      await db.exec((await readRepo(`supabase/migrations/${f}`)).replace('s.name collate "C", s.id', "s.created_at, s.name"));
      continue;
    }
    // CONTROL=anyname fills cells whatever name is stored on them (the first draft):
    // cells written for someone else must then come out wrong.
    if (process.env.CONTROL === "anyname" && f.startsWith("0032")) {
      await db.exec((await readRepo(`supabase/migrations/${f}`))
        .replace(/and \(w\.slot_name = r\.staff_name[\s\S]*?::date\)\);/, ";")
        .replace("and (stored_name = '' or stored_name = r.staff_name)", ""));
      continue;
    }
    await applyMigration(db, f);
  }
});

const idOf = async (name) => (await db.query("select id from staff where name = $1", [name])).rows[0].id;

/* ------------------------------------------------------------------ 0031 -- */

test("0031: legal_name added, empty; the three tables exist", async () => {
  const r = await db.query("select count(*)::int n, count(legal_name)::int named from staff");
  assert.ok(r.rows[0].n > 0);
  assert.equal(r.rows[0].named, 0);
  for (const t of ["staff_pay", "staff_clock", "staff_pins"]) {
    const c = await db.query(`select count(*)::int n from ${t}`);
    assert.equal(c.rows[0].n, 0, t);
  }
});

test("0031: a manager can't read PIN hashes at all", async () => {
  await assert.rejects(asUser(db, MANAGER, () => db.query("select * from staff_pins")), /permission denied/);
});

test("0031: managers can set pay and clock settings; the tablet can't", async () => {
  const hector = await idOf("Hector");
  await asUser(db, MANAGER, async () => {
    await db.query("insert into staff_pay (staff_id, hourly_rate) values ($1, 21.50)", [hector]);
    await db.query("insert into staff_clock (staff_id, no_early_limit) values ($1, true)", [hector]);
    const r = await db.query("select hourly_rate::text from staff_pay where staff_id = $1", [hector]);
    assert.equal(r.rows[0].hourly_rate, "21.50");
  });
  await assert.rejects(
    asUser(db, TABLET, () => db.query("insert into staff_clock (staff_id, no_early_limit) values ($1, true)", [hector])),
    /row-level security/
  );
});

/* ------------------------------------------------------------------ 0032 -- */

test("0032: no shift, name, timestamp or template cell changed", async () => {
  assert.equal(await snapshot(db), before);
});

test("0032: each cell gets the person the app shows there — unless it was written for someone else", async () => {
  const { rows } = await db.query("select week_start::text, group_key, slot_index, slot_name, staff_id from weekly_placeholder_schedules");
  let checked = 0, filled = 0;
  for (const r of rows) {
    const person = roster[r.group_key][r.slot_index];
    // no stored name: theirs from this week on (the far-ahead week), nobody's in the past
    const agrees = person && (r.slot_name === person.name || (r.slot_name === "" && r.week_start === "2099-01-05"));
    assert.equal(r.staff_id, agrees ? person.id : null, `${r.week_start} ${r.group_key} slot ${r.slot_index} (${r.slot_name})`);
    checked++;
    if (r.staff_id) filled++;
  }
  assert.ok(checked > 100 && filled > 100, `checked ${checked} cells, ${filled} with a person`);
  // the tie: Freddy (by name) sits above Temo on the BOH grid, and the cells say so
  assert.deepEqual(roster.boh.map((p) => p.name).slice(0, 3), ["Hector", "Freddy", "Temo"]);
  const boh1 = await db.query(`select distinct s.name from weekly_placeholder_schedules w join staff s on s.id = w.staff_id
                                where w.group_key = 'boh' and w.slot_index = 1`);
  assert.deepEqual(boh1.rows.map((r) => r.name), ["Freddy"]);
  const tmpl = await db.query("select group_key, slot_index, staff_id from placeholder_schedule");
  for (const r of tmpl.rows) {
    const person = roster[r.group_key][r.slot_index];
    assert.equal(r.staff_id, person ? person.id : null, `template ${r.group_key} slot ${r.slot_index}`);
  }
});

test("0032: Freddy and Jon are one record each, on both of their grids", async () => {
  const freddy = await idOf("Freddy");
  const jon = await idOf("Jon");
  const g = async (id) => (await db.query(
    "select distinct group_key from weekly_placeholder_schedules where staff_id = $1 order by 1", [id])).rows.map((r) => r.group_key);
  assert.deepEqual(await g(freddy), ["boh", "kitchen"]);
  assert.deepEqual(await g(jon), ["kitchen", "management"]);
});

test("0032: cells written for someone else stay empty and are listed by check 2; none carries the wrong person", async () => {
  const ghost = await db.query("select staff_id from weekly_placeholder_schedules where slot_name = 'Ghost'");
  assert.equal(ghost.rows[0].staff_id, null);
  const robert = await db.query("select count(*)::int n, count(staff_id)::int with_person from weekly_placeholder_schedules where slot_name = 'Robert'");
  assert.equal(robert.rows[0].n, 7);
  assert.equal(robert.rows[0].with_person, 0);
  const [listQuery, mustBeEmpty] = (await checkBlocks("0032_boh_slot_staff_ids.sql"))["2"];
  const names = lastRows(await db.exec(listQuery)).map((x) => `${x.stored_name}->${x.shown_now}`);
  assert.ok(names.includes("Robert->Oryan"), names.join(", "));
  assert.ok(names.includes("Ghost->null"), names.join(", "));
  assert.deepEqual(lastRows(await db.exec(mustBeEmpty)), []);
});

test("0032: a new cell is filled only when its stored name agrees with the roster", async () => {
  await asUser(db, MANAGER, async () => {
    const put = (slot, wd, name) => db.query(`insert into weekly_placeholder_schedules (week_start, group_key, slot_index, slot_name, weekday, shift_type)
      values ('2027-02-01', 'kitchen', $1, $2, $3, 'OFF') returning staff_id`, [slot, name, wd]);
    assert.equal((await put(0, 0, roster.kitchen[0].name)).rows[0].staff_id, roster.kitchen[0].id);
    assert.equal((await put(0, 1, "")).rows[0].staff_id, roster.kitchen[0].id);
    assert.equal((await put(0, 2, "Someone Else")).rows[0].staff_id, null);
    // the template has no stored name: by roster
    const t = await db.query(`insert into placeholder_schedule (group_key, slot_index, weekday, shift_type) values ('kitchen', 0, 0, 'OFF')
      on conflict (group_key, slot_index, weekday) do update set shift_type = excluded.shift_type returning staff_id`);
    assert.equal(t.rows[0].staff_id, roster.kitchen[0].id);
  });
});

test("0032: the database and the app agree on every grid's order, ties included", async () => {
  await db.exec("begin");
  try {
    // two ties whose name order is the opposite of their creation order
    await db.exec(`
      insert into staff (name, role, section, created_at) values ('Zed', 'Kitchen', 'Kitchen', '2020-01-01'), ('Abe', 'Kitchen', 'Kitchen', '2021-01-01'),
                                                              ('abe', 'Kitchen', 'Kitchen', '2019-01-01');
      insert into staff_roles (staff_id, role, is_primary, sort_order)
        select id, 'Kitchen', true, 40 from staff where name in ('Zed', 'Abe', 'abe');`);
    const app = await appRoster(db);
    const { rows } = await db.query("select group_key, slot_index, staff_name from public.slot_roster() order by 1, 2");
    for (const gk of Object.keys(GROUP_ROLE)) {
      assert.deepEqual(rows.filter((r) => r.group_key === gk).map((r) => r.staff_name), app[gk].map((p) => p.name), gk);
    }
    assert.deepEqual(app.kitchen.slice(-3).map((p) => p.name), ["Abe", "Zed", "abe"]);
  } finally {
    await db.exec("rollback");
  }
});

test("0032: the app's writes (as a manager) still work and get the staff ID", async () => {
  // A person added to BOH on the Staff tab: staff row + staff_roles appended.
  const { rows } = await db.query("insert into staff (name, role, section) values ('Charles', 'BOH', 'BOH') returning id");
  const charles = rows[0].id;
  await db.query("insert into staff_roles (staff_id, role, is_primary, sort_order) values ($1, 'BOH', true, 4)", [charles]);
  await asUser(db, MANAGER, async () => {
    // upsertWeeklyPlaceholder for the new row (no staff_id in the payload)
    await db.query(`insert into weekly_placeholder_schedules (week_start, group_key, slot_index, slot_name, weekday, shift_type, updated_at)
                    values ($1, 'boh', 4, 'Charles', 2, 'BOH_STD', now())
                    on conflict (week_start, group_key, slot_index, weekday)
                    do update set slot_name = excluded.slot_name, shift_type = excluded.shift_type, updated_at = excluded.updated_at`, [OPEN_WEEK]);
    const a = await db.query("select staff_id from weekly_placeholder_schedules where week_start = $1 and group_key = 'boh' and slot_index = 4", [OPEN_WEEK]);
    assert.equal(a.rows[0].staff_id, charles);
    // changing a shift on the open week keeps the person
    await db.query(`insert into weekly_placeholder_schedules (week_start, group_key, slot_index, slot_name, weekday, shift_type, updated_at)
                    values ($1, 'boh', 0, 'Hector', 3, 'MID_12_8', now())
                    on conflict (week_start, group_key, slot_index, weekday)
                    do update set slot_name = excluded.slot_name, shift_type = excluded.shift_type, updated_at = excluded.updated_at`, [OPEN_WEEK]);
    const b = await db.query("select staff_id, shift_type from weekly_placeholder_schedules where week_start = $1 and group_key = 'boh' and slot_index = 0 and weekday = 3", [OPEN_WEEK]);
    assert.equal(b.rows[0].shift_type, "MID_12_8");
    assert.equal(b.rows[0].staff_id, roster.boh[0].id);
  });
});

test("0032: a locked week still refuses a shift change, and now also a change of person", async () => {
  await assert.rejects(
    asUser(db, MANAGER, () => db.query(`update weekly_placeholder_schedules set shift_type = 'MID_12_8'
      where week_start = $1 and group_key = 'boh' and slot_index = 0 and weekday = 0`, [LOCKED_WEEK])),
    /locked for the week of/
  );
  await assert.rejects(
    asUser(db, MANAGER, () => db.query(`update weekly_placeholder_schedules set staff_id = $2
      where week_start = $1 and group_key = 'boh' and slot_index = 0 and weekday = 0`, [LOCKED_WEEK, roster.boh[1].id])),
    /locked for the week of/
  );
  // a same-value re-save (what the app's Save does) is still fine
  await asUser(db, MANAGER, () => db.query(`update weekly_placeholder_schedules set shift_type = shift_type, updated_at = now()
      where week_start = $1 and group_key = 'boh'`, [LOCKED_WEEK]));
});

test("0032: deleting a staff member on a locked week still works; their cells empty, never handed on", async () => {
  // A throwaway person FIRST in the kitchen roster (so once they're gone, someone else
  // slides into their slot number), with a cell in a week that is then locked.
  const week = "2027-01-11";
  const { rows } = await db.query("insert into staff (name, role, section) values ('Tmp', 'Kitchen', 'Kitchen') returning id");
  const tmp = rows[0].id;
  await db.query("insert into staff_roles (staff_id, role, is_primary, sort_order) values ($1, 'Kitchen', true, -1)", [tmp]);
  const slot = (await appRoster(db)).kitchen.findIndex((p) => p.id === tmp);
  assert.equal(slot, 0);
  // one cell named for them, one with no stored name (both are theirs: the roster puts them there)
  await db.query(`insert into weekly_placeholder_schedules (week_start, group_key, slot_index, slot_name, weekday, shift_type)
                  values ($1, 'kitchen', $2, 'Tmp', 0, 'MID_12_8'), ($1, 'kitchen', $2, '', 1, 'MID_12_8')`, [week, slot]);
  await db.query("insert into schedule_weeks (week_start, section, locked, locked_at) values ($1, 'BOHKITCHEN', true, now())", [week]);
  const cells = "select staff_id from weekly_placeholder_schedules where week_start = $1 and slot_index = $2 and group_key = 'kitchen' order by weekday";
  const filled = await db.query(cells, [week, slot]);
  assert.deepEqual(filled.rows.map((r) => r.staff_id), [tmp, tmp]);
  await asUser(db, MANAGER, () => db.query("delete from staff where id = $1", [tmp]));
  // (asUser rolls back — do it for real to see the after-state)
  await db.query("delete from staff where id = $1", [tmp]);
  const after = await db.query(cells, [week, slot]);
  assert.deepEqual(after.rows.map((r) => r.staff_id), [null, null]);
});

test("0032: running it again changes nothing", async () => {
  const s1 = await db.query("select week_start::text, group_key, slot_index, weekday, staff_id from weekly_placeholder_schedules order by 1,2,3,4");
  await applyMigration(db, "0032_boh_slot_staff_ids.sql");
  const s2 = await db.query("select week_start::text, group_key, slot_index, weekday, staff_id from weekly_placeholder_schedules order by 1,2,3,4");
  assert.deepEqual(s2.rows, s1.rows);
});

/* ------------------------------------------------------------------ 0033 -- */

test("0033: one settings row with the defaults; bad values refused", async () => {
  const r = await db.query("select early_window_minutes, auto_clockout_time::text, time_zone, close_times from clock_settings");
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].early_window_minutes, 5);
  assert.equal(r.rows[0].auto_clockout_time, "00:00:00");
  assert.equal(r.rows[0].time_zone, "America/New_York");
  assert.equal(r.rows[0].close_times.thu, "23:30");
  await assert.rejects(db.query("insert into clock_settings (id) values (false)"), /check/);
  await assert.rejects(db.query("update clock_settings set time_zone = 'Mars/Olympus'"), /unknown time zone/);
  await assert.rejects(db.query(`update clock_settings set close_times = close_times || '{"fri":"25:00"}'`), /HH:MM/);
  await asUser(db, MANAGER, async () => {
    await db.query("update clock_settings set early_window_minutes = 10");
    assert.equal((await db.query("select early_window_minutes from clock_settings")).rows[0].early_window_minutes, 10);
  });
});

test("0033: shift options have empty start / end times; the shift guard still allows setting them", async () => {
  const r = await db.query("select count(*)::int n, count(start_time)::int s from role_shift_options");
  assert.ok(r.rows[0].n > 0);
  assert.equal(r.rows[0].s, 0);
  await db.exec(await readRepo("supabase/fixes/2026-12-21_shift_start_times.sql"));
  const b = await db.query("select start_time::text, end_time from role_shift_options where role = 'BOH' and code = 'BOH_STD'");
  assert.equal(b.rows[0].start_time, "15:00:00");
  assert.equal(b.rows[0].end_time, null);
});

test("0033: signed-in clients can't write punches directly; managers can read them", async () => {
  const hector = await idOf("Hector");
  await assert.rejects(
    asUser(db, MANAGER, () => db.query(`insert into time_punches (client_id, staff_id, clock_in, source)
      values (gen_random_uuid(), $1, now(), 'manager_edit')`, [hector])),
    /permission denied/
  );
  // what the clock functions (0035, running as the owner) will do:
  await db.query(`insert into time_punches (client_id, staff_id, clock_in, source, device_id)
                  values ('aaaaaaaa-0000-0000-0000-000000000001', $1, '2026-12-21T20:58:00Z', 'tablet', 'kitchen-tablet')`, [hector]);
  const seen = await asUser(db, MANAGER, () => db.query("select count(*)::int n from time_punches"));
  assert.equal(seen.rows[0].n, 1);
});

test("0033: one open punch per person; the same client ID can't be stored twice", async () => {
  const hector = await idOf("Hector");
  await assert.rejects(db.query(`insert into time_punches (client_id, staff_id, clock_in, source)
    values (gen_random_uuid(), $1, now(), 'tablet')`, [hector]), /time_punches_one_open/);
  const temo = await idOf("Temo");
  await assert.rejects(db.query(`insert into time_punches (client_id, staff_id, clock_in, source)
    values ('aaaaaaaa-0000-0000-0000-000000000001', $1, now(), 'tablet')`, [temo]), /client_id/);
});

test("0033: closing an open punch is allowed; changing a recorded time needs the audited path", async () => {
  const id = (await db.query("select id from time_punches where client_id = 'aaaaaaaa-0000-0000-0000-000000000001'")).rows[0].id;
  await assert.rejects(db.query("update time_punches set clock_in = clock_in - interval '1 hour' where id = $1", [id]), /changes only through the Timesheet/);
  await assert.rejects(db.query("update time_punches set clock_out = clock_in - interval '1 minute', out_source = 'tablet' where id = $1", [id]), /out_after_in/);
  await assert.rejects(db.query("update time_punches set clock_out = clock_in + interval '1 hour' where id = $1", [id]), /out_source/);
  await db.query("update time_punches set clock_out = '2026-12-22T04:31:00Z', out_source = 'tablet' where id = $1", [id]);
  await assert.rejects(db.query("update time_punches set clock_out = '2026-12-22T04:45:00Z' where id = $1", [id]), /changes only through the Timesheet/);
  // raising a review flag needs no audit row; clearing one does
  await db.query("update time_punches set needs_review = true, review_reasons = array['not_scheduled'] where id = $1", [id]);
  await assert.rejects(db.query("update time_punches set needs_review = false where id = $1", [id]), /changes only through the Timesheet/);
  await assert.rejects(db.query("update time_punches set review_reasons = '{}' where id = $1", [id]), /changes only through the Timesheet/);
  // the audited path (0035's functions set this for their own transaction)
  await db.exec("begin");
  await db.query("select set_config('hmng.punch_audit', 'on', true)");
  await db.query("update time_punches set clock_out = '2026-12-22T04:45:00Z' where id = $1", [id]);
  await db.exec("commit");
  const r = await db.query("select clock_out::text from time_punches where id = $1", [id]);
  assert.match(r.rows[0].clock_out, /04:45:00/);
  // the flag doesn't outlive its transaction
  await assert.rejects(db.query("update time_punches set clock_out = '2026-12-22T04:50:00Z' where id = $1", [id]), /changes only through the Timesheet/);
});

test("0033: punches are never deleted, not even on the audited path", async () => {
  const id = (await db.query("select id from time_punches limit 1")).rows[0].id;
  await assert.rejects(db.query("delete from time_punches where id = $1", [id]), /never deleted/);
  await db.exec("begin");
  await db.query("select set_config('hmng.punch_audit', 'on', true)");
  await assert.rejects(db.query("delete from time_punches where id = $1", [id]), /never deleted/);
  await db.exec("rollback");
});

test("0033: the audit log is append-only and needs a reason", async () => {
  const id = (await db.query("select id from time_punches limit 1")).rows[0].id;
  await assert.rejects(db.query(`insert into punch_edits (punch_id, action, reason) values ($1, 'edit', '  ')`, [id]), /check/);
  const e = await db.query(`insert into punch_edits (punch_id, action, manager_email, old_value, new_value, reason)
    values ($1, 'edit', 'manager@example.test', '{"clock_out":"04:31"}', '{"clock_out":"04:45"}', 'Left at 11:45, forgot to punch') returning id`, [id]);
  await assert.rejects(db.query("update punch_edits set reason = 'x' where id = $1", [e.rows[0].id]), /audit log/);
  await assert.rejects(db.query("delete from punch_edits where id = $1", [e.rows[0].id]), /audit log/);
  await assert.rejects(asUser(db, MANAGER, () => db.query(`insert into punch_edits (punch_id, action, reason) values ($1, 'edit', 'x')`, [id])), /permission denied/);
});

test("0033: a staff member with punches can't be deleted (only made inactive)", async () => {
  const hector = await idOf("Hector");
  await assert.rejects(db.query("delete from staff where id = $1", [hector]), /foreign key|violates/);
  await db.query("update staff set active = false where id = $1", [hector]);
  await db.query("update staff set active = true where id = $1", [hector]);
});

/* ------------------------------------------------------------------ 0034 -- */

const claimsTablet = TABLET;

test("0034: is_tablet() is true only for the tablet's app_metadata role", async () => {
  assert.equal((await db.query("select public.is_tablet() t")).rows[0].t, false); // no login (service / SQL editor)
  assert.equal((await asUser(db, MANAGER, () => db.query("select public.is_tablet() t"))).rows[0].t, false);
  assert.equal((await asUser(db, claimsTablet, () => db.query("select public.is_tablet() t"))).rows[0].t, true);
  const selfMade = { ...MANAGER, user_metadata: { role: "tablet" } };
  assert.equal((await asUser(db, selfMade, () => db.query("select public.is_tablet() t"))).rows[0].t, false);
});

async function countsAs(claims) {
  return asUser(db, claims, async () => {
    const tables = await db.query(`
      select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind in ('r','p')
         and has_table_privilege('authenticated', c.oid, 'select') order by 1`);
    const out = {};
    for (const { relname } of tables.rows) {
      out[relname] = (await db.query(`select count(*)::int n from public.${relname}`)).rows[0].n;
    }
    return out;
  });
}

test("0034: the tablet reads 0 rows from every table; a manager reads them all", async () => {
  const tablet = await countsAs(claimsTablet);
  const manager = await countsAs(MANAGER);
  const nonEmpty = Object.entries(manager).filter(([, n]) => n > 0).map(([t]) => t);
  for (const must of ["staff", "staff_roles", "role_shift_options", "schedule_patterns", "placeholder_schedule",
    "weekly_placeholder_schedules", "schedule_weeks", "time_punches", "punch_edits", "clock_settings"]) {
    assert.ok(nonEmpty.includes(must), `manager should see rows in ${must}`);
  }
  const seenByTablet = Object.entries(tablet).filter(([, n]) => n > 0);
  assert.deepEqual(seenByTablet, [], "the tablet saw rows");
  assert.ok(Object.keys(tablet).length >= 25, `checked ${Object.keys(tablet).length} tables`);
  assert.ok(!("staff_pins" in tablet) && !("staff_pins" in manager), "staff_pins has no grants at all");
});

test("0034: every public table with RLS has the no_tablet policy (check 1 of the file)", async () => {
  const sql = (await readRepo("supabase/migrations/0034_tablet_login.sql"))
    .split("--   1)")[1].split("--   2)")[0].split("\n").filter((l) => /^--\s{8}/.test(l)).map((l) => l.replace(/^--\s{8}/, "")).join("\n");
  const r = await db.query(sql);
  const missing = r.rows.filter((x) => !x.rls_on || !x.no_tablet).map((x) => x.table_name);
  assert.deepEqual(missing, []);
});

test("0034: the tablet can't write; a manager's ordinary writes still work", async () => {
  await assert.rejects(
    asUser(db, claimsTablet, () => db.query("insert into calendar_notes (date, note) values (current_date, 'tablet write test')")),
    /row-level security/
  );
  const hector = await idOf("Hector");
  const updated = await asUser(db, claimsTablet, () => db.query("update staff set active = false where id = $1", [hector]));
  assert.equal(updated.affectedRows, 0, "the tablet's update must reach no rows");
  await asUser(db, MANAGER, async () => {
    await db.query("insert into calendar_notes (date, note) values (current_date, 'manager note')");
    await db.query("update staff set scheduling_note = 'test' where id = $1", [hector]);
    await db.query(`insert into weekly_placeholder_schedules (week_start, group_key, slot_index, slot_name, weekday, shift_type)
                    values ('2027-01-04', 'boh', 0, 'Hector', 0, 'BOH_STD')`);
  });
});

test("0034: the tablet can't save a tip sheet through the app's save function", async () => {
  await assert.rejects(
    asUser(db, claimsTablet, () => db.query(`select public.save_tip_sheet('2026-12-20'::date, '[{"path":["floor_cash"],"before":null,"after":100}]'::jsonb, null)`)),
    /row-level security|violates|permission/
  );
  const r = await asUser(db, MANAGER, () => db.query(`select public.save_tip_sheet('2026-12-20'::date, '[{"path":["floor_cash"],"before":null,"after":100}]'::jsonb, null) as res`));
  assert.ok(r.rows.length === 1);
});

test("0034: check 2 of the file, as written: the tablet sees 0 rows everywhere; the manager version doesn't", async () => {
  const file = await readRepo("supabase/migrations/0034_tablet_login.sql");
  const block = file.split("--   2)")[1].split("--      Expect")[0].split("\n")
    .filter((l) => /^--\s{8}/.test(l)).map((l) => l.replace(/^--\s{8}/, "")).join("\n");
  const select = block.split("set local role authenticated;")[1].split("rollback;")[0];
  // the whole block runs as pasted (begin … rollback)
  await db.exec(block);
  const tablet = await asUser(db, TABLET, () => db.query(select));
  assert.ok(tablet.rows.length >= 25, `${tablet.rows.length} tables`);
  assert.deepEqual(tablet.rows.filter((r) => r.rows_seen !== 0), []);
  const manager = await asUser(db, MANAGER, () => db.query(select));
  assert.ok(manager.rows.filter((r) => r.rows_seen > 0).length >= 10, "manager sees the real counts");
});

test("0031–0034: every check written in the files runs as pasted", async () => {
  let ran = 0;
  for (const f of ["0031_staff_clock_fields.sql", "0032_boh_slot_staff_ids.sql", "0033_time_punches.sql", "0034_tablet_login.sql"]) {
    const blocks = await checkBlocks(f);
    assert.ok(Object.keys(blocks).length >= 2, `${f}: found ${Object.keys(blocks).length} checks`);
    for (const [n, chunks] of Object.entries(blocks)) {
      for (const sql of chunks) {
        try {
          await db.exec(sql);
          ran++;
        } catch (e) {
          await db.exec("rollback").catch(() => {});
          // 0034 check 5 is meant to be refused
          if (f.startsWith("0034") && n === "5" && /row-level security/.test(e.message)) { ran++; continue; }
          assert.fail(`${f} check ${n} failed: ${e.message}\n${sql}`);
        }
      }
    }
  }
  assert.ok(ran >= 16, `ran ${ran} check queries`);
});

test("0034: Supabase's rls_auto_enable (live, security definer) can't be called by the tablet", async () => {
  // Stand-in with the live signature: an event-trigger function. Postgres refuses to run
  // one as a plain function call, so its security-definer rights are out of reach.
  await db.exec(`create or replace function public.rls_auto_enable() returns event_trigger
    language plpgsql security definer as $$ begin end $$;`);
  try {
    await assert.rejects(asUser(db, TABLET, () => db.query("select public.rls_auto_enable()")), /trigger/);
  } finally {
    await db.exec("drop function public.rls_auto_enable()");
  }
});

test("0031–0034: running them all again changes nothing", async () => {
  const s1 = await snapshot(db);
  const p1 = await db.query("select tablename, policyname from pg_policies where schemaname = 'public' order by 1, 2");
  for (const f of ["0031_staff_clock_fields.sql", "0032_boh_slot_staff_ids.sql", "0033_time_punches.sql", "0034_tablet_login.sql"]) {
    await applyMigration(db, f);
  }
  assert.equal(await snapshot(db), s1);
  const p2 = await db.query("select tablename, policyname from pg_policies where schemaname = 'public' order by 1, 2");
  assert.deepEqual(p2.rows, p1.rows);
  const settings = await db.query("select count(*)::int n from clock_settings");
  assert.equal(settings.rows[0].n, 1);
});

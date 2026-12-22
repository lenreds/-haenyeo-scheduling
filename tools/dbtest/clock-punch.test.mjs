// Clock-In round 1, step 3: the punch rules of migration 0035, as the tablet uses them.
//   PGLITE_DIR=<folder with @electric-sql/pglite installed> npm run dbtest
// CONTROL=<name> breaks one rule on purpose; the tests must then fail (see `controls`).
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { TABLET } from "./supabase-stub.mjs";
import { liveAfterStep2, setNow, sandbox, as, one, idOf, nyc } from "./clock-fixture.mjs";

const controls = {
  noearly: ["if clock_now() < opens_at and not who.no_early_limit then", "if false then"],
  hectorlimit: ["if clock_now() < opens_at and not who.no_early_limit then", "if clock_now() < opens_at then"],
  noreview: ["why := array_append(why, 'not_scheduled');", "null;"],
  nolock: ["if r.locked_until > clock_now() then", "if false then"],
  nofirstpin: ["why := array_append(why, 'first_pin');", "null;"],
  rounded: ["at_time timestamptz := date_trunc('second', clock_now());", "at_time timestamptz := date_bin('15 minutes', clock_now() + interval '7.5 minutes', '2000-01-01');"],
  norepeat: ["(p_action = 'in' and client_id = p_client_id) or (p_action = 'out' and out_client_id = p_client_id)", "false"],
};
const change = (file, sql) => {
  const c = controls[process.env.CONTROL];
  if (!c || !file.startsWith("0035")) return sql;
  if (!sql.includes(c[0])) throw new Error("control text not found: " + process.env.CONTROL);
  return sql.replace(c[0], () => c[1]);
};

let db;
test.before(async () => { db = await liveAfterStep2({ change }); });

const T = (name, fn) => test(name, () => sandbox(db, fn));
const at = (local) => setNow(db, local);
const setPin = async (name, pin, client = randomUUID()) => { const id = await idOf(db, name); return as(db, TABLET, () => one(db, "select clock_set_pin($1, $2, $3, 'tab-1')", [id, pin, client])); };
const punch = async (name, pin, action, client = randomUUID()) => { const id = await idOf(db, name); return as(db, TABLET, () => one(db, "select clock_punch($1, $2, $3, $4, 'tab-1')", [id, pin, action, client])); };
const rows = async (name) => (await db.query("select t.* from time_punches t join staff s on s.id = t.staff_id where s.name = $1 order by clock_in", [name])).rows;
// A PIN that is past its "first punch" flag.
const oldPin = async (name, pin) => {
  await db.query("insert into staff_pins (staff_id, pin_hash, pin_set_at) select id, crypt($2, gen_salt('bf', 4)), '2026-11-01' from staff where name = $1", [name, pin]);
  await db.query(`insert into time_punches (client_id, staff_id, clock_in, clock_out, source, out_source, created_at)
                  select gen_random_uuid(), id, '2026-12-01T20:00Z', '2026-12-02T02:00Z', 'tablet', 'tablet', '2026-12-01T20:00Z' from staff where name = $1`, [name]);
};
const todays = async (name) => (await rows(name)).filter((r) => r.clock_in > new Date("2026-12-10"));

T("in and out at the exact second, never rounded", async () => {
  await oldPin("Temo", "2468");
  await at("2026-12-22 14:58:07");
  const i = await punch("Temo", "2468", "in");
  assert.equal(i.ok, true);
  assert.equal(nyc(i.at), "12/22, 2:58:07 PM");
  await at("2026-12-22 22:41:39");
  const o = await punch("Temo", "2468", "out");
  assert.equal(nyc(o.at), "12/22, 10:41:39 PM");
  const [p] = await todays("Temo");
  assert.equal(nyc(p.clock_in), "12/22, 2:58:07 PM");
  assert.equal(nyc(p.clock_out), "12/22, 10:41:39 PM");
  assert.equal(p.source, "tablet");
  assert.equal(p.out_source, "tablet");
  assert.equal(p.device_id, "tab-1");
  assert.equal(p.scheduled_code, "BOH_STD");
  assert.equal(nyc(p.scheduled_start), "12/22, 3:00:00 PM");
  assert.equal(p.needs_review, false);
  assert.deepEqual(p.review_reasons, []);
  assert.deepEqual(o.week, { minutes: 463, shifts: 1, planned: 5 }); // 7 h 43 m 32 s
});

T("early: refused until exactly 5 minutes before, and says from when; nothing recorded", async () => {
  await oldPin("Temo", "2468");
  await at("2026-12-22 14:54:59");
  const r = await punch("Temo", "2468", "in");
  assert.equal(r.ok, false);
  assert.equal(r.error, "too_early");
  assert.equal(nyc(r.from), "12/22, 2:55:00 PM");
  assert.equal((await todays("Temo")).length, 0);
  await at("2026-12-22 14:55:00");
  assert.equal((await punch("Temo", "2468", "in")).ok, true);
});

T("the early window is the setting, not a fixed 5", async () => {
  await db.exec("update clock_settings set early_window_minutes = 20");
  await oldPin("Temo", "2468");
  await at("2026-12-22 14:41:00");
  assert.equal((await punch("Temo", "2468", "in")).ok, true);
});

T("Hector: no early limit, by his setting and not his name", async () => {
  await oldPin("Hector", "1357");
  await at("2026-12-22 11:12:00");
  const r = await punch("Hector", "1357", "in");
  assert.equal(r.ok, true);
  assert.equal((await todays("Hector"))[0].needs_review, false);
});
T("Hector with the setting off is held to the window", async () => {
  await db.exec("update staff_clock set no_early_limit = false");
  await oldPin("Hector", "1357");
  await at("2026-12-22 11:12:00");
  assert.equal((await punch("Hector", "1357", "in")).error, "too_early");
});

T("a shift with no start time yet: early is recorded, not blocked", async () => {
  await oldPin("Jason", "1111"); // KITCHEN_HOT, a station shift
  await at("2026-12-22 09:03:00");
  assert.equal((await punch("Jason", "1111", "in")).ok, true);
  const [p] = await todays("Jason");
  assert.equal(p.needs_review, false);
  assert.equal(p.scheduled_code, "KITCHEN_HOT");
  assert.equal(p.scheduled_start, null);
});

T("not on today's schedule: allowed, flagged", async () => {
  await oldPin("Charles", "4321"); // off on Tuesday
  await at("2026-12-22 16:20:00");
  const r = await punch("Charles", "4321", "in");
  assert.equal(r.ok, true);
  assert.deepEqual(r.reasons, ["not_scheduled"]);
  const [p] = await todays("Charles");
  assert.equal(p.needs_review, true);
  assert.equal(p.scheduled_code, null);
});

T("requested off (RO), an approved day off and an open coverage gap all count as not scheduled", async () => {
  await oldPin("Temo", "2468");
  await at("2026-12-26 16:00:00"); // Saturday: Temo's RO
  assert.deepEqual((await punch("Temo", "2468", "in")).reasons, ["not_scheduled"]);
  for (const [who, pin, type] of [["Kelvin", "7777", "OFF"], ["Freddy", "8888", "GAP"]]) {
    await db.query("insert into schedule_overrides (staff_id, date, override_type) select id, '2026-12-26', $2 from staff where name = $1", [who, type]);
    await oldPin(who, pin);
    assert.deepEqual((await punch(who, pin, "in")).reasons, ["not_scheduled"], who);
  }
});

T("a swapped-in shift for the day counts, with its own start time", async () => {
  await db.query("insert into schedule_overrides (staff_id, date, override_type, is_swap) select id, '2026-12-22', 'KITCHEN_3PMCOLD', true from staff where name = 'Charles'");
  await oldPin("Charles", "4321");
  await at("2026-12-22 14:30:00");
  assert.equal((await punch("Charles", "4321", "in")).error, "too_early");
  await at("2026-12-22 14:57:00");
  assert.deepEqual((await punch("Charles", "4321", "in")).reasons, []);
});

T("a week never saved uses the usual week, as Set Schedule shows it", async () => {
  await db.query("insert into placeholder_schedule (group_key, slot_index, weekday, shift_type) values ('boh', 1, 2, 'BOH_STD')"); // Temo, Tuesday
  await oldPin("Temo", "2468");
  await at("2026-12-29 13:00:00"); // the next week: no saved rows
  assert.equal((await punch("Temo", "2468", "in")).error, "too_early");
  await db.query("insert into weekly_placeholder_schedules (week_start, group_key, slot_index, slot_name, weekday, shift_type) values ('2026-12-28', 'boh', 0, 'Freddy', 1, 'OFF')");
  assert.deepEqual((await punch("Temo", "2468", "in")).reasons, ["not_scheduled"]); // saved now, and Temo has no cell
});

T("nobody can be in twice, or out twice", async () => {
  await oldPin("Temo", "2468");
  await at("2026-12-22 14:58:00");
  assert.equal((await punch("Temo", "2468", "out")).error, "not_in");
  await punch("Temo", "2468", "in");
  await at("2026-12-22 15:10:00");
  const again = await punch("Temo", "2468", "in");
  assert.equal(again.error, "already_in");
  assert.equal(nyc(again.since), "12/22, 2:58:00 PM");
  await punch("Temo", "2468", "out");
  assert.equal((await punch("Temo", "2468", "out")).error, "not_in");
  assert.equal((await todays("Temo")).length, 1);
});

T("the same tap sent twice records one punch and gets the same answer", async () => {
  await oldPin("Temo", "2468");
  const [c1, c2] = [randomUUID(), randomUUID()];
  await at("2026-12-22 14:58:00");
  const a = await punch("Temo", "2468", "in", c1);
  await at("2026-12-22 14:58:09");
  const b = await punch("Temo", "2468", "in", c1);
  assert.equal(b.ok, true);
  assert.equal(b.at, a.at);
  await at("2026-12-22 22:00:00");
  const c = await punch("Temo", "2468", "out", c2);
  await at("2026-12-22 22:00:08");
  const d = await punch("Temo", "2468", "out", c2);
  assert.equal(d.at, c.at);
  assert.equal((await todays("Temo")).length, 1);
  // someone else can't use that ID to read or change it
  await oldPin("Freddy", "8888");
  assert.equal((await punch("Freddy", "8888", "in", c1)).error, "bad_request");
});

T("a second clock-in the same day: allowed, flagged", async () => {
  await oldPin("Temo", "2468");
  await at("2026-12-22 14:58:00"); await punch("Temo", "2468", "in");
  await at("2026-12-22 15:20:00"); await punch("Temo", "2468", "out");
  await at("2026-12-22 15:21:00");
  const r = await punch("Temo", "2468", "in");
  assert.deepEqual(r.reasons, ["second_punch"]);
  assert.equal(r.week.shifts, 1); // one day worked, not two shifts
});

T("first time: makes a PIN and is in; flagged once, then not again", async () => {
  await at("2026-12-22 14:57:00");
  const r = await setPin("Temo", "2468");
  assert.equal(r.ok, true);
  assert.equal(r.pin_saved, true);
  assert.deepEqual(r.reasons, ["first_pin"]);
  const stored = await one(db, "select pin_hash from staff_pins k join staff s on s.id = k.staff_id where s.name = 'Temo'");
  assert.match(stored, /^\$2a\$/);
  await at("2026-12-22 22:30:00"); await punch("Temo", "2468", "out");
  await at("2026-12-23 14:57:00");
  assert.deepEqual((await punch("Temo", "2468", "in")).reasons, []);
});

T("first time but too early: the PIN is kept, no punch; the later first punch is flagged", async () => {
  await at("2026-12-22 14:00:00");
  const r = await setPin("Temo", "2468");
  assert.equal(r.error, "too_early");
  assert.equal(r.pin_saved, true);
  assert.equal((await rows("Temo")).length, 0);
  await at("2026-12-22 14:56:00");
  assert.deepEqual((await punch("Temo", "2468", "in")).reasons, ["first_pin"]);
});

T("a PIN can't be made over an existing one, or be anything but 4 digits", async () => {
  await oldPin("Temo", "2468");
  await at("2026-12-22 14:58:00");
  assert.equal((await setPin("Temo", "9999")).error, "pin_exists");
  assert.equal((await punch("Temo", "9999", "in")).ok, false);
  assert.equal((await punch("Temo", "2468", "in")).ok, true);
  for (const bad of ["123", "12345", "12a4", "", null, "１２３４"]) assert.equal((await setPin("Freddy", bad)).error, "bad_request", String(bad));
  assert.equal((await punch("Freddy", "1234", "in")).error, "no_pin");
});

T("the same first-PIN tap sent twice records one punch", async () => {
  await at("2026-12-22 14:57:00");
  const c = randomUUID();
  const a = await setPin("Temo", "2468", c);
  const b = await setPin("Temo", "2468", c);
  assert.equal(b.ok, true);
  assert.equal(b.at, a.at);
  assert.equal((await rows("Temo")).length, 1);
});

T("5 wrong PINs lock that name for 5 minutes, right PIN included; others aren't affected", async () => {
  await oldPin("Temo", "2468"); await oldPin("Freddy", "8888");
  await at("2026-12-22 14:58:00");
  for (const left of [4, 3, 2, 1]) {
    const r = await punch("Temo", "0000", "in");
    assert.equal(r.error, "wrong_pin");
    assert.equal(r.tries_left, left);
  }
  const l = await punch("Temo", "0000", "in");
  assert.equal(l.error, "locked");
  assert.equal(nyc(l.until), "12/22, 3:03:00 PM");
  await at("2026-12-22 15:02:59");
  assert.equal((await punch("Temo", "2468", "in")).error, "locked");
  assert.equal((await punch("Freddy", "8888", "in")).ok, true);
  await at("2026-12-22 15:03:00");
  assert.equal((await punch("Temo", "2468", "in")).ok, true);
});

T("a right PIN clears the wrong tries", async () => {
  await oldPin("Temo", "2468");
  await at("2026-12-22 14:58:00");
  for (let i = 0; i < 4; i++) await punch("Temo", "0000", "in");
  await punch("Temo", "2468", "in");
  assert.equal((await punch("Temo", "0000", "out")).tries_left, 4);
});

T("trying to make a PIN for someone who has one counts as a wrong try", async () => {
  await oldPin("Temo", "2468");
  await at("2026-12-22 14:58:00");
  for (let i = 0; i < 5; i++) await setPin("Temo", "0000");
  assert.equal((await punch("Temo", "2468", "in")).error, "locked");
});

T("people off the clock list, FOH and inactive people can't clock in or make a PIN", async () => {
  await at("2026-12-22 14:58:00");
  const foh = await one(db, "select name from staff where section = 'FOH' limit 1");
  await db.exec("update staff set active = false where name = 'Kelvin'");
  for (const who of ["Jenny", "Jon", "Len", foh, "Kelvin"]) {
    assert.equal((await setPin(who, "1234")).error, "not_on_clock", who);
    await oldPin(who, "1234");
    assert.equal((await punch(who, "1234", "in")).error, "not_on_clock", who);
  }
});

T("someone taken off the list or made inactive mid-shift can still clock out", async () => {
  await oldPin("Temo", "2468");
  await at("2026-12-22 14:58:00"); await punch("Temo", "2468", "in");
  await db.exec("update staff set active = false where name = 'Temo'; delete from staff_roles where staff_id = (select id from staff where name = 'Temo');");
  await at("2026-12-22 21:00:00");
  const b = await as(db, TABLET, () => one(db, "select clock_board()"));
  assert.ok(b.people.some((p) => p.name === "Temo" && p.in_since));
  assert.equal((await punch("Temo", "2468", "out")).ok, true);
});

T("left open: closed at exactly midnight, flagged, logged; the tablet then says so", async () => {
  await oldPin("Hector", "1357");
  await at("2026-12-22 14:58:00"); await punch("Hector", "1357", "in");
  await at("2026-12-22 23:59:59");
  assert.equal(await one(db, "select clock_close_overdue()"), 0);
  await at("2026-12-23 00:07:00");
  const out = await punch("Hector", "1357", "out");
  assert.equal(out.error, "auto_closed");
  assert.equal(nyc(out.at), "12/23, 12:00:00 AM");
  const [p] = await todays("Hector");
  assert.equal(nyc(p.clock_out), "12/23, 12:00:00 AM");
  assert.equal(p.out_source, "auto_clockout");
  assert.equal(p.needs_review, true);
  assert.deepEqual(p.review_reasons, ["auto_clockout"]);
  const log = (await db.query("select action, manager_id from punch_edits where punch_id = $1", [p.id])).rows;
  assert.deepEqual(log, [{ action: "auto_clockout", manager_id: null }]);
  assert.equal(await one(db, "select clock_close_overdue()"), 0); // once only
  await at("2026-12-23 14:58:00");
  assert.equal((await punch("Hector", "1357", "in")).ok, true);
});

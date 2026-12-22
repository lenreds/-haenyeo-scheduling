// Clock-In round 1, step 3: who can call what, what the tablet is shown, the automatic
// clock-out times, and the managers' punch functions (migrations 0035 + 0036).
//   PGLITE_DIR=<folder with @electric-sql/pglite installed> npm run dbtest
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { TABLET, MANAGER, applyMigration, readRepo } from "./supabase-stub.mjs";
import { liveAfterStep2, setNow, sandbox, as, one, idOf, nyc, WEEK } from "./clock-fixture.mjs";

const ANON = { role: "anon" };
let db;
test.before(async () => { db = await liveAfterStep2(); });
const T = (name, fn) => test(name, () => sandbox(db, fn));
const at = (local) => setNow(db, local);
const board = () => as(db, TABLET, () => one(db, "select clock_board()"));
const week = (section, w) => as(db, TABLET, () => one(db, "select clock_schedule($1, $2)", [section, w]));
const OPEN_TO_SIGNED_IN = ["clock_board", "clock_close_overdue", "clock_punch", "clock_reset_pin", "clock_schedule", "clock_set_pin", "punch_delete", "punch_resolve", "punch_save"];

/* ---------------------------------------------------------------- access ---- */

T("only the nine intended functions can be called, and none signed out", async () => {
  const { rows } = await db.query(`
    select p.proname as name, has_function_privilege('anon', p.oid, 'execute') as anon, has_function_privilege('authenticated', p.oid, 'execute') as signed_in
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and (p.proname like 'clock\\_%' or p.proname like 'punch\\_%') and p.prorettype <> 'trigger'::regtype`);
  assert.deepEqual(rows.filter((r) => r.signed_in).map((r) => r.name).sort(), OPEN_TO_SIGNED_IN);
  assert.deepEqual(rows.filter((r) => r.anon).map((r) => r.name), []);
});

T("every definer function pins its search path and checks who is calling", async () => {
  const { rows } = await db.query(`select p.proname as name, p.proconfig::text as cfg, p.prosrc as src from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                                    where n.nspname = 'public' and p.prosecdef order by 1`);
  assert.deepEqual(rows.map((r) => r.name), OPEN_TO_SIGNED_IN);
  for (const r of rows) {
    assert.match(r.cfg || "", /search_path=/, r.name);
    if (r.name !== "clock_close_overdue") assert.match(r.src, /perform clock_require_(tablet|manager)\(\);/, r.name);
  }
});

T("the tablet's functions refuse a manager; the managers' refuse the tablet; signed out gets nothing", async () => {
  await at("2026-12-22 14:58:00");
  const id = await idOf(db, "Temo");
  const tablet = [["select clock_board()"], ["select clock_schedule('boh', $1)", [WEEK]], ["select clock_punch($1, '1234', 'in', $2)", [id, randomUUID()]], ["select clock_set_pin($1, '1234', $2)", [id, randomUUID()]]];
  const manager = [["select punch_save(null, $1, now(), null, 'x')", [id]], ["select punch_delete($1, 'x')", [randomUUID()]], ["select punch_resolve($1, 'x')", [randomUUID()]], ["select clock_reset_pin($1)", [id]]];
  for (const [sql, args] of tablet) await assert.rejects(as(db, MANAGER, () => db.query(sql, args)), /Only the clock tablet/, sql);
  for (const [sql, args] of manager) await assert.rejects(as(db, TABLET, () => db.query(sql, args)), /Only a signed-in manager/, sql);
  for (const [sql, args] of [...tablet, ...manager, ["select clock_close_overdue()"]]) await assert.rejects(as(db, ANON, () => db.query(sql, args)), /permission denied/, sql);
});

T("the tablet still reads no table, and can't write a punch or PIN directly", async () => {
  await at("2026-12-22 14:58:00");
  const temo = await idOf(db, "Temo");
  assert.equal((await as(db, TABLET, () => one(db, "select clock_set_pin($1, $2, $3)", [temo, "2468", randomUUID()]))).ok, true); // so there is a punch to find
  for (const t of ["staff", "time_punches", "punch_edits", "weekly_placeholder_schedules", "schedule_overrides", "role_shift_options", "clock_settings", "staff_clock", "tip_sheets"]) {
    assert.equal(await as(db, TABLET, () => one(db, `select count(*)::int from ${t}`)), 0, t);
  }
  await assert.rejects(as(db, TABLET, () => db.query("select * from staff_pins")), /permission denied/);
  await assert.rejects(as(db, MANAGER, () => db.query("select * from staff_pins")), /permission denied/);
  await assert.rejects(as(db, MANAGER, () => db.query("update time_punches set clock_in = now()")), /permission denied/);
});

T("nothing private reaches the tablet", async () => {
  await db.exec(`update staff set personal_email = name || '@secret.test', phone = '555-0100', legal_name = 'Legalname, X', scheduling_note = 'secret-note';
                 insert into staff_pay (staff_id, hourly_rate) select id, 77.77 from staff where name = 'Temo';
                 insert into schedule_weeks (week_start, section, published, published_at) values ('2026-12-21', 'FOH', true, now());`);
  await at("2026-12-22 14:58:00");
  const temo = await idOf(db, "Temo");
  const set = await as(db, TABLET, () => one(db, "select clock_set_pin($1, '2468', $2)", [temo, randomUUID()]));
  assert.equal(set.ok, true);
  const all = JSON.stringify([await board(), await week("boh", WEEK), await week("foh", WEEK), set]);
  assert.doesNotMatch(all, /secret|555-0100|Legalname|77\.77|\$2a\$|2468|pin_hash|email|minutes":\d+[^}]*"name/i);
  const b = await board();
  assert.deepEqual(Object.keys(b.people[0]).sort(), ["auto_out_at", "done", "id", "in_since", "locked_until", "name", "on_clock", "pin_set"]);
});

/* -------------------------------------------------- what the tablet shows ---- */

T("today: who can clock in, and the line-up as Set Schedule has it", async () => {
  await at("2026-12-22 14:58:00");
  const b = await board();
  assert.equal(b.today, "2026-12-22");
  assert.equal(b.close, "22:30");
  assert.deepEqual(b.people.map((p) => p.name), ["Charles", "Freddy", "Hector", "Jason", "Kelvin", "Temo"]);
  assert.deepEqual(b.lineup.map((l) => `${l.name} ${l.start || "-"} ${l.on_clock}`),
    ["Freddy 12:00 true", "Temo 15:00 true", "Hector 15:00 true", "Kelvin 15:00 true", "Jenny - false", "Jason - true"]);
  assert.equal(b.lineup.find((l) => l.name === "Jenny").label, "Yes"); // as Set Schedule shows it
});

T("in, done, and closed-at-midnight show on the board", async () => {
  const [temo, freddy] = [await idOf(db, "Temo"), await idOf(db, "Freddy")];
  const who = async (n) => (await board()).people.find((p) => p.name === n);
  await at("2026-12-22 14:58:00");
  await as(db, TABLET, () => one(db, "select clock_set_pin($1, '2468', $2)", [temo, randomUUID()]));
  await as(db, TABLET, () => one(db, "select clock_set_pin($1, '8888', $2)", [freddy, randomUUID()]));
  assert.equal(nyc((await who("Temo")).in_since), "12/22, 2:58:00 PM");
  await at("2026-12-22 20:01:00");
  await as(db, TABLET, () => one(db, "select clock_punch($1, '8888', 'out', $2)", [freddy, randomUUID()]));
  assert.deepEqual([(await who("Freddy")).in_since, (await who("Freddy")).done], [null, true]);
  await at("2026-12-23 00:20:00"); // the board itself closes what's overdue
  const t = await who("Temo");
  assert.equal(t.in_since, null);
  assert.equal(nyc(t.auto_out_at), "12/23, 12:00:00 AM");
  await at("2026-12-23 13:00:00");
  assert.equal((await who("Temo")).auto_out_at, null);
  assert.equal((await who("Temo")).done, false);
});

T("BOH/Kitchen week: shown as last saved though not published; RO and off apart", async () => {
  await at("2026-12-22 14:58:00");
  const w = await week("boh", WEEK);
  assert.equal(w.state, "saved");
  assert.deepEqual(w.rows.map((r) => r.name), ["Freddy", "Temo", "Hector", "Jenny", "Kelvin", "Jason", "Charles"]);
  const temo = w.rows[1].days;
  assert.deepEqual(temo.map((d) => d.day), ["2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26", "2026-12-27"]);
  assert.deepEqual(temo.map((d) => d.off || d.start), ["OFF", "15:00", "15:00", "15:00", "15:00", "RO", "15:00"]);
  await db.exec("insert into schedule_weeks (week_start, section, published, published_at) values ('2026-12-21', 'BOHKITCHEN', true, now())");
  assert.equal((await week("boh", WEEK)).state, "published");
});

T("a change saved in Set Schedule shows on the tablet at once; an approved day off shows RO", async () => {
  await at("2026-12-22 14:58:00");
  await db.exec("update weekly_placeholder_schedules set shift_type = 'BOH_2PMCL' where week_start = '2026-12-21' and group_key = 'boh' and slot_index = 1 and weekday = 1");
  const req = await one(db, "insert into rail_requests (staff_id, type, dates, status) select id, 'REQUEST OFF', 'Dec 23', 'approved' from staff where name = 'Temo' returning id");
  await db.query("insert into schedule_overrides (staff_id, date, override_type, rail_request_id) select id, '2026-12-23', 'OFF', $1 from staff where name = 'Temo'", [req]);
  const temo = (await week("boh", WEEK)).rows[1].days;
  assert.equal(temo[0].start, "14:00");
  assert.equal(temo[2].off, "RO");
});

T("other weeks: not set yet until saved; far-off, odd and mistyped weeks are refused", async () => {
  await at("2026-12-22 14:58:00");
  assert.deepEqual([(await week("boh", "2026-12-28")).state, (await week("boh", "2026-12-28")).rows], ["not_set", []]);
  for (const w of ["2026-12-22", "2027-03-01", null]) assert.equal((await week("boh", w)).error, "bad_request", String(w));
  assert.equal((await week("management", WEEK)).error, "bad_request");
});

T("this week, never saved: the usual week, and it says so", async () => {
  await db.exec("insert into placeholder_schedule (group_key, slot_index, weekday, shift_type) values ('boh', 1, 2, 'BOH_STD')");
  await at("2026-12-29 14:58:00");
  const w = await week("boh", "2026-12-28");
  assert.equal(w.state, "usual");
  assert.deepEqual(w.rows[1].days.map((d) => d.off || d.start), ["OFF", "15:00", "OFF", "OFF", "OFF", "OFF", "OFF"]);
});

T("FOH: nothing until that week is published, then names, roles and shifts", async () => {
  await at("2026-12-22 14:58:00");
  const [srv] = (await db.query("select id, name, role from staff where section = 'FOH' and active and role = 'Servers' order by created_at, name limit 1")).rows;
  await db.query("insert into weekly_schedules (week_start, staff_id, weekday, shift_type) values ('2026-12-21', $1, 2, 'SV_4FC'), ('2026-12-21', $1, 3, 'OFF')", [srv.id]);
  const before = await week("foh", WEEK);
  assert.deepEqual([before.state, before.rows], ["not_published", []]);
  await db.exec("insert into schedule_weeks (week_start, section, published) values ('2026-12-21', 'BOHKITCHEN', true)"); // BOH's mark isn't FOH's
  assert.equal((await week("foh", WEEK)).state, "not_published");
  await db.exec("insert into schedule_weeks (week_start, section, published) values ('2026-12-21', 'FOH', true)");
  const w = await week("foh", WEEK);
  assert.equal(w.state, "published");
  const row = w.rows.find((r) => r.name === srv.name);
  assert.equal(row.role, "Servers");
  assert.deepEqual(row.days.map((d) => d.off || d.label), ["OFF", "4pm-FC", "OFF", "OFF", "OFF", "OFF", "OFF"]);
  assert.ok(!w.rows.some((r) => ["Temo", "Jenny", "Jon"].includes(r.name)));
});

T("shift names on the tablet are the app's own (SHIFT_META in App.jsx)", async () => {
  const app = await readRepo("src/App.jsx");
  const meta = app.slice(app.indexOf("const SHIFT_META = {"), app.indexOf("\n};", app.indexOf("const SHIFT_META = {")));
  const names = new Map([...meta.matchAll(/^\s*(\w+): \{ label: "([^"]+)"/gm)].map((m) => [m[1], m[2]]));
  assert.ok(names.size > 25);
  const { rows } = await db.query("select code, label from role_shift_options where not is_off");
  const wrong = rows.filter((r) => names.has(r.code) && names.get(r.code) !== r.label);
  assert.deepEqual(wrong, []);
});

/* --------------------------------------------------- automatic clock-out ---- */

T("the cutoff: the next midnight, also on both clock-change nights, and when the time is changed", async () => {
  const cut = async (local) => nyc(await one(db, "select clock_cutoff($1::timestamp at time zone 'America/New_York')", [local]));
  assert.equal(await cut("2026-12-22 15:00"), "12/23, 12:00:00 AM");
  assert.equal(await cut("2026-12-23 00:00"), "12/24, 12:00:00 AM");
  assert.equal(await cut("2026-12-23 00:30"), "12/24, 12:00:00 AM");
  assert.equal(await cut("2026-10-31 15:00"), "11/1, 12:00:00 AM"); // clocks go back that night
  assert.equal(await cut("2026-11-01 15:00"), "11/2, 12:00:00 AM");
  assert.equal(await cut("2027-03-13 15:00"), "3/14, 12:00:00 AM"); // clocks go forward
  assert.equal(await cut("2027-03-14 15:00"), "3/15, 12:00:00 AM");
  await db.exec("update clock_settings set auto_clockout_time = '02:00'");
  assert.equal(await cut("2026-12-22 15:00"), "12/23, 2:00:00 AM");
  assert.equal(await cut("2026-12-23 01:00"), "12/23, 2:00:00 AM");
});

T("0036: one job every 5 minutes, and running it again doesn't add another", async () => {
  await applyMigration(db, "0036_auto_clockout.sql");
  const { rows } = await db.query("select jobname, schedule, command from cron.job order by 1");
  assert.deepEqual(rows.map((r) => `${r.jobname} ${r.schedule}`), ["clock-auto-clockout */5 * * * *", "clock-cron-tidy 17 9 * * *"]);
  await db.exec(rows[0].command);
  await db.exec(rows[1].command);
});

T("0035 can be run again without changing anything recorded", async () => {
  await at("2026-12-22 14:58:00");
  const temo = await idOf(db, "Temo");
  await as(db, TABLET, () => one(db, "select clock_set_pin($1, '2468', $2)", [temo, randomUUID()]));
  const snap = async () => JSON.stringify([(await db.query("select * from time_punches")).rows, (await db.query("select * from staff_pins")).rows]);
  const before = await snap();
  await applyMigration(db, "0035_punch_rules.sql");
  assert.equal(await snap(), before);
});

/* -------------------------------------------------------------- managers ---- */

const save = (id, staff, i, o, why = "fixed") => as(db, MANAGER, () => one(db, "select punch_save($1, $2, $3::timestamp at time zone 'America/New_York', $4::timestamp at time zone 'America/New_York', $5)", [id, staff, i, o, why]));
const edits = async (id) => (await db.query("select action, manager_id, manager_email, old_value, new_value, reason from punch_edits where punch_id = $1 order by created_at", [id])).rows;
const row = async (id) => (await db.query("select * from time_punches where id = $1", [id])).rows[0];

T("managers add, edit, delete and restore; each is logged with who, old, new and why", async () => {
  await at("2026-12-23 11:00:00");
  const temo = await idOf(db, "Temo");
  const id = await save(null, temo, "2026-12-22 15:00", "2026-12-22 22:10", "forgot to clock in");
  await save(id, null, "2026-12-22 14:45", "2026-12-22 22:10", "came early");
  await as(db, MANAGER, () => db.query("select punch_delete($1, 'wrong person')", [id]));
  assert.ok((await row(id)).deleted_at);
  await as(db, MANAGER, () => db.query("select punch_delete($1, 'was right', true)", [id]));
  assert.equal((await row(id)).deleted_at, null);
  const log = await edits(id);
  assert.deepEqual(log.map((e) => [e.action, e.reason]), [["add", "forgot to clock in"], ["edit", "came early"], ["delete", "wrong person"], ["restore", "was right"]]);
  assert.ok(log.every((e) => e.manager_id === MANAGER.sub && e.manager_email === MANAGER.email));
  assert.equal(nyc(log[1].old_value.clock_in), "12/22, 3:00:00 PM");
  assert.equal(nyc(log[1].new_value.clock_in), "12/22, 2:45:00 PM");
  assert.equal((await row(id)).source, "manager_edit");
});

T("fixing an automatic clock-out clears its flag; 'looks right' clears one without changing times", async () => {
  const temo = await idOf(db, "Temo");
  await at("2026-12-22 14:58:00");
  await as(db, TABLET, () => one(db, "select clock_set_pin($1, '2468', $2)", [temo, randomUUID()]));
  await at("2026-12-23 11:00:00");
  await as(db, MANAGER, () => one(db, "select clock_close_overdue()"));
  const id = await one(db, "select id from time_punches where staff_id = $1", [temo]);
  assert.deepEqual((await row(id)).review_reasons, ["first_pin", "auto_clockout"]);
  await save(id, null, "2026-12-22 14:58", "2026-12-22 22:31", "left 10:31");
  const p = await row(id);
  assert.deepEqual([p.needs_review, p.out_source, nyc(p.clock_out)], [false, "manager_edit", "12/22, 10:31:00 PM"]);
  assert.equal(p.reviewed_by, MANAGER.sub);

  const charles = await idOf(db, "Charles");
  await at("2026-12-22 16:00:00");
  await as(db, TABLET, () => one(db, "select clock_set_pin($1, '4321', $2)", [charles, randomUUID()]));
  const c = await one(db, "select id from time_punches where staff_id = $1", [charles]);
  const before = await row(c);
  await as(db, MANAGER, () => db.query("select punch_resolve($1, 'covering for Jason')", [c]));
  const after = await row(c);
  assert.deepEqual([after.needs_review, after.clock_in, after.clock_out], [false, before.clock_in, null]);
  assert.equal((await edits(c)).at(-1).action, "resolve");
});

T("what a manager can't save: no reason, backwards, future, too long, overlapping, left open in the past", async () => {
  await at("2026-12-23 11:00:00");
  const temo = await idOf(db, "Temo");
  const id = await save(null, temo, "2026-12-22 15:00", "2026-12-22 22:00");
  await assert.rejects(save(null, temo, "2026-12-21 15:00", "2026-12-21 22:00", "  "), /short reason/);
  await assert.rejects(save(null, temo, "2026-12-21 15:00", "2026-12-21 14:00"), /after the clock-in/);
  await assert.rejects(save(null, temo, "2026-12-23 12:00", null), /hasn't happened/);
  await assert.rejects(save(null, temo, "2026-12-20 01:00", "2026-12-21 02:00"), /24 hours/);
  await assert.rejects(save(null, temo, "2026-12-22 21:59", "2026-12-22 23:00"), /overlaps/);
  await assert.rejects(save(null, temo, "2026-12-21 15:00", null), /clock-out time too/);
  await assert.rejects(save(id, await idOf(db, "Freddy"), "2026-12-22 15:00", "2026-12-22 22:00"), /moved to someone else/);
  assert.ok(await save(null, temo, "2026-12-22 22:00", "2026-12-22 23:00")); // back to back is fine
});

T("Reset PIN: the old one stops working, the person makes a new one, even mid-shift", async () => {
  const temo = await idOf(db, "Temo");
  const tab = (sql, args) => as(db, TABLET, () => one(db, sql, args));
  await at("2026-12-22 14:58:00");
  await tab("select clock_set_pin($1, '2468', $2)", [temo, randomUUID()]);
  await as(db, MANAGER, () => db.query("select clock_reset_pin($1)", [temo]));
  await at("2026-12-22 22:00:00");
  assert.equal((await tab("select clock_punch($1, '2468', 'out', $2)", [temo, randomUUID()])).error, "no_pin");
  const made = await tab("select clock_set_pin($1, '9753', $2)", [temo, randomUUID()]);
  assert.deepEqual([made.ok, made.error, made.pin_saved], [false, "already_in", true]);
  assert.equal((await tab("select clock_punch($1, '9753', 'out', $2)", [temo, randomUUID()])).ok, true);
  assert.equal(await one(db, "select count(*)::int from time_punches where staff_id = $1", [temo]), 1);
});

import test from "node:test";
import assert from "node:assert/strict";
import {
  clockTime, shortTime, longDate, localDate, minutesInto, minText, hoursText, addDays, monthDay, weekdayShort,
  stationOf, shiftSpan, closeMin, shiftText, cellFor, statusOf, todayView, refusalText,
} from "./clockView.js";

const at = (local, off = "-05:00") => `2026-12-22T${local}${off}`;

test("times are the restaurant's, whatever the device's own zone", () => {
  assert.equal(clockTime("2026-12-22T20:58:41Z"), "3:58 PM");
  assert.equal(shortTime("2026-12-22T20:58:41Z"), "3:58");
  assert.equal(clockTime("2026-12-23T05:00:00Z"), "12:00 AM");
  assert.equal(clockTime("2026-07-01T20:00:00Z"), "4:00 PM"); // summer time
  assert.equal(longDate("2026-12-23T03:00:00Z"), "Tuesday, Dec 22");
  assert.equal(localDate("2026-12-23T03:00:00Z"), "2026-12-22");
  assert.equal(minutesInto(at("15:58:00"), "2026-12-22"), 958);
  assert.equal(minutesInto("2026-12-23T00:10:00-05:00", "2026-12-22"), 1450);
});

test("minutes and hours in words", () => {
  assert.equal(minText(900), "3:00");
  assert.equal(minText(900, "tight"), "3");
  assert.equal(minText(930, "tight"), "3:30");
  assert.equal(minText(0, "full"), "12:00 AM");
  assert.equal(minText(1440, "full"), "12:00 AM");
  assert.equal(minText(720, "full"), "12:00 PM");
  assert.equal(hoursText(463), "7h 43m");
  assert.equal(hoursText(60), "1h 0m");
});

test("dates across months and years", () => {
  assert.equal(addDays("2026-12-28", 7), "2027-01-04");
  assert.equal(addDays("2026-03-08", 1), "2026-03-09");
  assert.equal(monthDay("2026-12-21"), "Dec 21");
  assert.equal(weekdayShort("2026-12-21"), "Mon");
});

test("the station comes out of the shift's name; a name that is only a time uses the grid", () => {
  for (const [label, group, want] of [
    ["3pm Hot", "kitchen", "Hot"], ["Hot", "kitchen", "Hot"], ["3pm Cold", "kitchen", "Cold"], ["Grill", "boh", "Grill"],
    ["3p – Close", "boh", "BOH"], ["12p – 8p", "boh", "BOH"], ["2pm-CL", "boh", "BOH"], ["9a – 5p", "kitchen", "Kitchen"],
    ["3:30pm Pre-cook", "kitchen", "Pre-cook"], ["Yes", "kitchen", "Kitchen"], ["FM", "management", "FM"], ["", "boh", "BOH"], [null, null, ""],
  ]) assert.equal(stationOf(label, group), want, String(label));
});

test("spans: no end means close, and past midnight keeps going", () => {
  assert.deepEqual(shiftSpan({ start: "15:00", end: null }, "22:30"), { start: 900, end: 1350 });
  assert.deepEqual(shiftSpan({ start: "12:00", end: "20:00" }, "22:30"), { start: 720, end: 1200 });
  assert.deepEqual(shiftSpan({ start: "18:00", end: "01:00" }, "22:30"), { start: 1080, end: 1500 });
  assert.equal(shiftSpan({ start: null, end: null }, "22:30"), null);
  assert.equal(closeMin("00:30"), 1470);
  assert.equal(closeMin(null), 1440);
});

test("week grid shorthand", () => {
  assert.deepEqual(cellFor({ off: "OFF" }), { text: "—", kind: "off" });
  assert.deepEqual(cellFor({ off: "RO" }), { text: "RO", kind: "ro" });
  assert.deepEqual(cellFor({ label: "3p – Close", start: "15:00", end: null }), { text: "3–CL", kind: "on" });
  assert.deepEqual(cellFor({ label: "12p – 8p", start: "12:00", end: "20:00" }), { text: "12–8", kind: "on" });
  assert.deepEqual(cellFor({ label: "3pm Hot", start: "15:00", end: null }), { text: "3–CL", note: "Hot", kind: "on" });
  assert.deepEqual(cellFor({ label: "Hot", start: null, end: null }), { text: "Hot", kind: "on" });
  assert.deepEqual(cellFor({ label: "4pm-FC" }), { text: "4pm-FC", kind: "on" });
  assert.deepEqual(cellFor({ label: "Yes" }), { text: "Yes", kind: "on" });
  assert.equal(shiftText({ start: "15:00", end: null }), "3:00 PM – Close");
  assert.equal(shiftText({ label: "Hot", start: null }), "Hot");
});

const board = (over = {}) => ({
  today: "2026-12-22", time_zone: "America/New_York", close: "22:30",
  people: [
    { id: "f", name: "Freddy", on_clock: true, in_since: at("11:58:20"), done: false, auto_out_at: null },
    { id: "h", name: "Hector", on_clock: true, in_since: null, done: false, auto_out_at: null },
    { id: "j", name: "Jason", on_clock: true, in_since: null, done: false, auto_out_at: null },
    { id: "c", name: "Charles", on_clock: true, in_since: null, done: false, auto_out_at: null },
  ],
  lineup: [
    { id: "f", name: "Freddy", group: "boh", on_clock: true, label: "12p – 8p", start: "12:00", end: "20:00" },
    { id: "h", name: "Hector", group: "boh", on_clock: true, label: "3p – Close", start: "15:00", end: null },
    { id: "y", name: "Jenny", group: "kitchen", on_clock: false, label: "Yes", start: null, end: null },
    { id: "j", name: "Jason", group: "kitchen", on_clock: true, label: "Hot", start: null, end: null },
  ],
  ...over,
});

test("today: green in, copper past start, grey coming up; Jenny is never late and has no tile", () => {
  const v = todayView(board(), at("15:10:00"));
  assert.deepEqual(v.rows.map((r) => [r.name, r.status, r.text]), [
    ["Freddy", "in", "12:00 – 8:00 · in"], ["Hector", "late", "3:00 – Close"], ["Jenny", "info", "Yes"], ["Jason", "soon", "Hot"],
  ]);
  assert.deepEqual(v.tiles.map((t) => [t.name, t.sub]), [["Freddy", "In since 11:58"], ["Hector", "BOH · 3:00 PM"], ["Jason", "Hot · today"]]);
  assert.deepEqual(v.others.map((t) => [t.name, t.sub]), [["Charles", "Not on today's list"]]);
  assert.equal(v.inCount, 1);
  assert.deepEqual([v.from, v.to, v.showNow], [720, 1440, true]);
});

test("late only after the start minute has passed", () => {
  const h = { on_clock: true, start: "15:00" };
  assert.equal(statusOf(h, {}, 899), "soon");
  assert.equal(statusOf(h, {}, 900), "soon");
  assert.equal(statusOf(h, {}, 901), "late");
  assert.equal(statusOf(h, { done: true }, 1200), "done");
});

test("someone working unscheduled, or closed at midnight, is on the main list", () => {
  const b = board();
  b.people[3].in_since = at("16:02:00");
  let v = todayView(b, at("16:10:00"));
  assert.deepEqual(v.tiles.at(-1), { id: "c", name: "Charles", status: "in", alert: false, sub: "In since 4:02" });
  assert.deepEqual(v.others, []);
  b.people[3] = { ...b.people[3], in_since: null, auto_out_at: at("00:00:00") };
  v = todayView(b, at("00:20:00"));
  assert.deepEqual([v.tiles.at(-1).alert, v.tiles.at(-1).sub], [true, "Clocked out at midnight — tell a manager"]);
});

test("a shift with no start time gets a bar once the person is in", () => {
  const b = board();
  assert.equal(todayView(b, at("14:00:00")).rows[3].span, null);
  b.people[2].in_since = at("14:40:00");
  assert.deepEqual(todayView(b, at("15:00:00")).rows[3], { id: "j", name: "Jason", status: "in", station: "Hot", span: { start: 880, end: 1350 }, text: "Hot · in" });
});

test("nobody scheduled, or no start times at all, still draws", () => {
  const v = todayView(board({ lineup: [], people: [] }), at("09:00:00"));
  assert.deepEqual([v.tiles, v.rows, v.from, v.to, v.showNow], [[], [], 720, 1440, false]);
});

test("refusals in plain words", () => {
  assert.equal(refusalText({ error: "too_early", from: at("15:55:00") }, "Jason"), "Too early — you can clock in from 3:55.");
  assert.equal(refusalText({ error: "wrong_pin", tries_left: 1 }, "Jason"), "Wrong PIN. 1 try left.");
  assert.equal(refusalText({ error: "locked", until: at("15:03:00") }, "Jason"), "Too many wrong tries. Jason is locked until 3:03.");
  assert.equal(refusalText({ error: "auto_closed", at: at("00:00:00") }, "Hector"), "You were clocked out automatically at 12:00 AM. Tell a manager the real time.");
  assert.match(refusalText(null), /didn't go through/);
});

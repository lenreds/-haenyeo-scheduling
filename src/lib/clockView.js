// What the clock tablet (/clock) shows, worked out from the database's answers.
// Pure: no network, no React. All times are shown in the restaurant's time zone and
// measured against the server's clock, so a tablet with the wrong time still reads right.

export const TZ = "America/New_York";
const GROUP_NAMES = { boh: "BOH", kitchen: "Kitchen", management: "Management" };
const DAY = 1440;

/* ---- times ---- */

const parts = (at, tz, opts) => new Intl.DateTimeFormat("en-US", { timeZone: tz, ...opts }).formatToParts(new Date(at));
const pick = (list, type) => list.find((p) => p.type === type)?.value;

// "3:58 PM"
export function clockTime(at, tz = TZ) {
  const p = parts(at, tz, { hour: "numeric", minute: "2-digit", hour12: true });
  return `${pick(p, "hour")}:${pick(p, "minute")} ${pick(p, "dayPeriod")}`;
}
// "3:58"
export const shortTime = (at, tz = TZ) => clockTime(at, tz).split(" ")[0];
// "Tuesday, Dec 22"
export function longDate(at, tz = TZ) {
  const p = parts(at, tz, { weekday: "long", month: "short", day: "numeric" });
  return `${pick(p, "weekday")}, ${pick(p, "month")} ${pick(p, "day")}`;
}
// "2026-12-22"
export function localDate(at, tz = TZ) {
  const p = parts(at, tz, { year: "numeric", month: "2-digit", day: "2-digit" });
  return `${pick(p, "year")}-${pick(p, "month")}-${pick(p, "day")}`;
}
// Minutes since midnight of `day` (a date like "2026-12-22"); past midnight it keeps counting.
export function minutesInto(at, day, tz = TZ) {
  const p = parts(at, tz, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const min = Number(pick(p, "hour")) * 60 + Number(pick(p, "minute"));
  return localDate(at, tz) > day ? min + DAY : min;
}
export function toMin(hhmm) {
  const m = /^(\d{1,2}):(\d{2})/.exec(hhmm || "");
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
// 930 -> "3:30"; full -> "3:30 PM"; tight -> "3:30", but "3" on the hour
export function minText(min, style = "short") {
  const m = ((min % DAY) + DAY) % DAY;
  const h = Math.floor(m / 60) % 12 || 12;
  const mm = String(m % 60).padStart(2, "0");
  if (style === "tight") return m % 60 ? `${h}:${mm}` : String(h);
  return style === "full" ? `${h}:${mm} ${m < 720 ? "AM" : "PM"}` : `${h}:${mm}`;
}
// 463 -> "7h 43m"
export function hoursText(minutes) {
  const m = Math.max(0, Math.floor(minutes || 0));
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/* ---- dates ---- */

export function addDays(day, n) {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export const monthDay = (day) => longDate(`${day}T12:00:00Z`, "UTC").split(", ")[1];
export const weekdayShort = (day) => longDate(`${day}T12:00:00Z`, "UTC").slice(0, 3);

/* ---- one shift ---- */

// The station in a shift's name: "3pm Hot" -> "Hot". A name that is only a time
// ("3p – Close") has none, so the person's grid is used.
export function stationOf(label, group) {
  const rest = String(label || "")
    .replace(/\b\d{1,2}(:\d{2})?\s*([ap]m?)?(?![a-z0-9])/gi, " ")
    .replace(/\b(close|cl)\b/gi, " ")
    .replace(/(^|\s)[–—-]+(?=\s|$)/g, " ")
    .replace(/\s+/g, " ").trim();
  return rest && rest !== "Yes" ? rest : GROUP_NAMES[group] || "";
}

// A shift with no end runs to close.
export function shiftSpan(shift, closeAt) {
  const start = toMin(shift?.start);
  if (start === null) return null;
  let end = toMin(shift.end) ?? closeMin(closeAt);
  if (end <= start) end += DAY;
  return { start, end };
}
export function closeMin(closeAt) {
  const m = toMin(closeAt);
  if (m === null) return DAY;
  return m < 720 ? m + DAY : m; // closing at 12:30 AM is late tonight, not this morning
}

// "3:00 PM – Close"; with no start time, the shift's own name
export function shiftText(shift) {
  const start = toMin(shift?.start);
  if (start === null) return shift?.label || "";
  const end = toMin(shift.end);
  return `${minText(start, "full")} – ${end === null ? "Close" : minText(end, "full")}`;
}

// A day in the week grid: "3–CL", "12–8", "RO", "—"
export function cellFor(day) {
  if (!day || day.off) return day?.off === "RO" ? { text: "RO", kind: "ro" } : { text: "—", kind: "off" };
  const start = toMin(day.start);
  if (start === null) return { text: day.label || "", kind: "on" };
  const end = toMin(day.end);
  const text = `${minText(start, "tight")}–${end === null ? "CL" : minText(end, "tight")}`;
  const station = stationOf(day.label, null);
  return station ? { text, note: station, kind: "on" } : { text, kind: "on" };
}

/* ---- today ---- */

export function statusOf(shift, person, nowMin) {
  if (person?.in_since) return "in";
  if (person?.done) return "done";
  if (!shift) return "extra";
  if (!shift.on_clock) return "info"; // on the schedule, but doesn't clock in
  const start = toMin(shift.start);
  return start !== null && nowMin > start ? "late" : "soon";
}

function tileFor(person, shift, status, tz) {
  let sub;
  if (status === "in") sub = `In since ${shortTime(person.in_since, tz)}`;
  else if (person.auto_out_at) sub = `Clocked out at ${clockTime(person.auto_out_at, tz) === "12:00 AM" ? "midnight" : clockTime(person.auto_out_at, tz)} — tell a manager`;
  else if (status === "done") sub = "Done for today";
  else if (!shift) sub = "Not on today's list";
  else {
    const start = toMin(shift.start);
    sub = `${stationOf(shift.label, shift.group)} · ${start === null ? "today" : minText(start, "full")}`;
  }
  return { id: person.id, name: person.name, status, alert: status !== "in" && !!person.auto_out_at, sub };
}

export function todayView(board, now) {
  const tz = board.time_zone || TZ;
  const nowMin = minutesInto(now, board.today, tz);
  const people = new Map(board.people.map((p) => [p.id, p]));
  const shiftOf = new Map(board.lineup.map((l) => [l.id, l]));
  const close = closeMin(board.close);

  const rows = board.lineup.map((l) => {
    const p = people.get(l.id);
    const status = statusOf(l, p, nowMin);
    const inMin = p?.in_since ? minutesInto(p.in_since, board.today, tz) : null;
    // A shift with no start time yet gets a bar once the person is in.
    const span = shiftSpan(l, board.close) || (inMin !== null ? { start: inMin, end: Math.max(close, inMin + 30) } : null);
    const start = toMin(l.start);
    const end = toMin(l.end);
    const time = start === null ? l.label : `${minText(start)} – ${end === null ? "Close" : minText(end)}`;
    return {
      id: l.id, name: l.name, status, span,
      station: stationOf(l.label, l.group),
      text: status === "in" ? `${time} · in` : status === "done" ? `${time} · done` : time,
    };
  });

  const starts = rows.filter((r) => r.span).map((r) => r.span.start);
  const from = Math.floor((starts.length ? Math.min(...starts) : 720) / 60) * 60;
  const to = Math.ceil(Math.max(DAY, close, ...rows.filter((r) => r.span).map((r) => r.span.end)) / 60) * 60;
  const ticks = [];
  for (let m = from; m <= to; m += 120) ticks.push(m);

  const tile = (p) => tileFor(p, shiftOf.get(p.id), statusOf(shiftOf.get(p.id), p, nowMin), tz);
  const scheduled = board.lineup.filter((l) => people.has(l.id)).map((l) => people.get(l.id));
  // Someone in, or closed at midnight, stays on the main list though not scheduled today.
  const alsoHere = board.people.filter((p) => !shiftOf.has(p.id) && (p.in_since || p.done || p.auto_out_at));
  const shown = new Set([...scheduled, ...alsoHere].map((p) => p.id));
  return {
    tiles: [...scheduled, ...alsoHere].map(tile),
    others: board.people.filter((p) => !shown.has(p.id)).map(tile),
    inCount: board.people.filter((p) => p.in_since).length,
    rows, from, to, ticks, nowMin,
    showNow: nowMin >= from && nowMin <= to,
  };
}

/* ---- messages ---- */

export function refusalText(res, name, tz = TZ) {
  switch (res?.error) {
    case "too_early": return `Too early — you can clock in from ${shortTime(res.from, tz)}.`;
    case "wrong_pin": return `Wrong PIN. ${res.tries_left} ${res.tries_left === 1 ? "try" : "tries"} left.`;
    case "locked": return `Too many wrong tries. ${name} is locked until ${shortTime(res.until, tz)}.`;
    case "pin_exists": return "You already have a PIN. Enter it here.";
    case "already_in": return res.since ? `You're already in, since ${shortTime(res.since, tz)}.` : "You're already clocked in.";
    case "not_in": return "You're not clocked in.";
    case "auto_closed": return `You were clocked out automatically at ${clockTime(res.at, tz)}. Tell a manager the real time.`;
    case "not_on_clock": return "You're not set up on this clock. Tell a manager.";
    default: return "That didn't go through. Try again, or tell a manager.";
  }
}

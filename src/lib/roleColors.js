// Screen-only role colours, short codes and head counts for Set Schedule
// (colors-and-mobile, 2026-12-31).
//
// Nothing here is read by Print, the PDFs or the schedule email. Those keep
// ROLE_COLOR in App.jsx. The colours are CSS variables (--rc-*, --rcf-*,
// --rct-* on :root in the App stylesheet) so they flip with Light/Dark.

// Count order: the order the "On shift" box lists roles in.
export const ROLE_TONES = {
  Servers: { key: "server", name: "Server", short: "Srv", one: "Server", many: "Servers" },
  "Busser/Runner": { key: "busser", name: "Busser/Runner", short: "Bus", one: "Busser", many: "Bussers" },
  Bar: { key: "bar", name: "Bartender", short: "Bar", one: "Bar", many: "Bar" },
  Host: { key: "host", name: "Host", short: "Host", one: "Host", many: "Hosts" },
  Expo: { key: "expo", name: "Expo", short: "Expo", one: "Expo", many: "Expo" },
  Training: { key: "training", name: "Training", short: "Trn", one: "Training", many: "Training" },
  // No colour of their own: plain glass chips.
  Kitchen: { key: null, name: "Kitchen", short: "Kit", one: "Kitchen", many: "Kitchen" },
  BOH: { key: null, name: "BOH", short: "BOH", one: "BOH", many: "BOH" },
  Management: { key: null, name: "Manager", short: "Mgr", one: "Manager", many: "Managers" },
};
const ORDER = Object.keys(ROLE_TONES);
const toneFor = (role) => ROLE_TONES[role] || { key: null, name: role, short: String(role || "").slice(0, 4), one: role, many: role };

export const roleName = (role) => toneFor(role).name;
export const roleShortName = (role) => toneFor(role).short;
export const countLabel = (role, n) => (n === 1 ? toneFor(role).one : toneFor(role).many);

const NEUTRAL_CHIP = { color: "var(--chip-text)", borderColor: "var(--line2)", background: "var(--chip)" };
// The chip for someone working `role`: 30% tint, outline in the role colour.
export function roleChipStyle(role) {
  const { key } = toneFor(role);
  return key ? { color: "var(--rc-ink)", borderColor: `var(--rc-${key})`, background: `var(--rcf-${key})` } : NEUTRAL_CHIP;
}
export function roleDotColor(role) {
  const { key } = toneFor(role);
  return key ? `var(--rc-${key})` : "var(--txt2)";
}
// The role's name as text (under a shift, in a heading).
export function roleTextColor(role) {
  const { key } = toneFor(role);
  return key ? `var(--rct-${key})` : "var(--txt2)";
}

// "4pm-FC" -> "4F", "5pm-CL" -> "5C", "6pm-SC" -> "6S", "Host 4pm" -> "4",
// "3p – Close" -> "3C", "9a – 5p" -> "9-5", "RO" -> "RO", Off -> "–".
// Anything it can't read (FM, Yes, a manager's own label) keeps its first
// four letters. The full label is always one tap away.
export function shortShiftCode(label) {
  const s = String(label || "").trim();
  if (!s || /^off$/i.test(s)) return "–";
  if (/(^|[^a-z])ro([^a-z]|$)/i.test(s)) return "RO";
  const times = [...s.matchAll(/(\d{1,2})(?::(\d{2}))?\s*(?:[ap]m?)?(?![a-z\d])/gi)].map((m) => m[1] + (m[2] && m[2] !== "00" ? `:${m[2]}` : ""));
  if (!times.length) return s.slice(0, 4);
  const cut = s.match(/(?:^|[^a-z])(fc|sc|cl|close)(?:[^a-z]|$)/i);
  if (cut) return times[0] + cut[1][0].toUpperCase();
  return times.length > 1 ? `${times[0]}-${times[1]}` : times[0];
}

// One day's head count. cells: [{ role, working, timeOff }], one per person row.
// Someone whose day off was approved on the Rail isn't working, whatever the
// cell under the flag says, so they're reported apart. A person in two rows
// (Kitchen and BOH) can only be working in one of them.
export function countDay(cells) {
  const byRole = {};
  let total = 0;
  let approvedOff = 0;
  for (const c of cells) {
    if (!c.working) continue;
    if (c.timeOff) { approvedOff++; continue; }
    byRole[c.role] = (byRole[c.role] || 0) + 1;
    total++;
  }
  return { total, approvedOff, roles: sortedRoles(byRole) };
}
export function countWeek(days) {
  const byRole = {};
  let total = 0;
  for (const d of days) {
    total += d.total;
    for (const { role, n } of d.roles) byRole[role] = (byRole[role] || 0) + n;
  }
  return { total, roles: sortedRoles(byRole) };
}
function sortedRoles(byRole) {
  const rank = (r) => { const i = ORDER.indexOf(r); return i < 0 ? ORDER.length : i; };
  return Object.entries(byRole).map(([role, n]) => ({ role, n })).sort((a, b) => rank(a.role) - rank(b.role));
}

// The clock tablet's account must be refused by the manager app (AuthGate) and by
// every /api endpoint (api/_lib/store.js isManager / managerEmail). Both sides use
// the same rule; this keeps the two copies identical.
import test from "node:test";
import assert from "node:assert/strict";
import * as app from "./accountRole.js";
import * as api from "../../api/_lib/account-role.js";

const cases = [
  ["no user", null, { tablet: false, manager: false }],
  ["undefined user", undefined, { tablet: false, manager: false }],
  ["manager, email provider", { id: "m1", app_metadata: { provider: "email", providers: ["email"] } }, { tablet: false, manager: true }],
  ["manager, no app_metadata", { id: "m2" }, { tablet: false, manager: true }],
  ["tablet", { id: "t1", app_metadata: { provider: "email", role: "tablet" } }, { tablet: true, manager: false }],
  // user_metadata is editable by the user themselves, so it must NOT make anyone a tablet
  // (or stop anyone being one): only app_metadata counts.
  ["role in user_metadata only", { id: "x1", user_metadata: { role: "tablet" }, app_metadata: {} }, { tablet: false, manager: true }],
  ["tablet trying to look like a manager via user_metadata", { id: "t2", app_metadata: { role: "tablet" }, user_metadata: { role: "manager" } }, { tablet: true, manager: false }],
  ["other app role", { id: "o1", app_metadata: { role: "admin" } }, { tablet: false, manager: true }],
  ["role spelled differently", { id: "o2", app_metadata: { role: "Tablet" } }, { tablet: false, manager: true }],
];

for (const [label, user, want] of cases) {
  test(`account role: ${label}`, () => {
    assert.equal(app.isTabletUser(user), want.tablet, "app isTabletUser");
    assert.equal(api.isTabletUser(user), want.tablet, "api isTabletUser");
    assert.equal(app.isManagerUser(user), want.manager, "app isManagerUser");
    assert.equal(api.isManagerUser(user), want.manager, "api isManagerUser");
  });
}

test("account role: the two copies have the same code", async () => {
  const { readFile } = await import("node:fs/promises");
  const body = (src) => src.replace(/^\s*\/\/.*$/gm, "").replace(/\s+/g, " ").trim();
  const a = await readFile(new URL("./accountRole.js", import.meta.url), "utf8");
  const b = await readFile(new URL("../../api/_lib/account-role.js", import.meta.url), "utf8");
  assert.equal(body(a), body(b));
});

import test from "node:test";
import assert from "node:assert/strict";
import { countDay, countLabel, countWeek, roleChipStyle, roleName, shortShiftCode } from "./roleColors.js";

test("short codes for the phone week view", () => {
  const cases = {
    "4pm-FC": "4F", "5pm-SC": "5S", "6pm-CL": "6C", "Host 4pm": "4", "Expo 5pm": "5", "Training 6pm": "6",
    "3p – Close": "3C", "9a – 5p": "9-5", "12p – 8p": "12-8", "4:30pm-FC": "4:30F",
    RO: "RO", Off: "–", "": "–", FM: "FM", Yes: "Yes", "Party help": "Part",
  };
  for (const [label, want] of Object.entries(cases)) assert.equal(shortShiftCode(label), want, label);
});

test("a chip is coloured by role; roles without a colour stay neutral", () => {
  assert.equal(roleChipStyle("Servers").borderColor, "var(--rc-server)");
  assert.equal(roleChipStyle("Kitchen").background, "var(--chip)");
  assert.equal(roleChipStyle("Something new").background, "var(--chip)");
  assert.equal(roleName("Bar"), "Bartender");
});

test("day count: off and approved time off don't count, order is fixed, zero roles aren't listed", () => {
  const c = (role, working = true, timeOff = false) => ({ role, working, timeOff });
  const d = countDay([c("Host"), c("Servers"), c("Bar"), c("Servers"), c("Busser/Runner"), c("Busser/Runner", true, true), c(null, false), c("Expo", false)]);
  assert.equal(d.total, 5);
  assert.equal(d.approvedOff, 1);
  assert.deepEqual(d.roles, [{ role: "Servers", n: 2 }, { role: "Busser/Runner", n: 1 }, { role: "Bar", n: 1 }, { role: "Host", n: 1 }]);
  assert.equal(countLabel("Servers", 2), "Servers");
  assert.equal(countLabel("Servers", 1), "Server");
  const w = countWeek([d, d, countDay([])]);
  assert.equal(w.total, 10);
  assert.deepEqual(w.roles[0], { role: "Servers", n: 4 });
});

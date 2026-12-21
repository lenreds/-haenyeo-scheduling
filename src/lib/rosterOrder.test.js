import test from "node:test";
import assert from "node:assert/strict";
import { compareRosterEntries } from "./rosterOrder.js";

const order = (list) => [...list].sort(compareRosterEntries).map((x) => x.name);

test("sort_order decides first", () => {
  assert.deepEqual(order([{ name: "Jason", sort: 3 }, { name: "Jenny", sort: 0 }, { name: "Kelvin", sort: 2 }]), ["Jenny", "Kelvin", "Jason"]);
});

test("a shared sort_order is broken by name (live 21 Dec: Freddy and Temo both 2)", () => {
  assert.deepEqual(order([{ name: "Temo", sort: 2 }, { name: "Freddy", sort: 2 }]), ["Freddy", "Temo"]);
  assert.deepEqual(order([{ name: "Freddy", sort: 2 }, { name: "Temo", sort: 2 }]), ["Freddy", "Temo"]);
});

test("same input in any order gives the same roster", () => {
  const people = [{ name: "b", sort: 1 }, { name: "A", sort: 1 }, { name: "a", sort: 1 }, { name: "Z", sort: 0 }];
  const want = order(people);
  for (let i = 0; i < 10; i++) {
    const shuffled = [...people].sort(() => Math.random() - 0.5);
    assert.deepEqual(order(shuffled), want);
  }
  assert.deepEqual(want, ["Z", "A", "a", "b"]); // code-point order: capitals first, as collate "C"
});

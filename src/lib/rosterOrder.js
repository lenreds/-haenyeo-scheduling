// Order of the people in a BOH / Kitchen / Management grid: staff_roles.sort_order,
// then name. The Staff tab saves a person's position as their current row number, so
// after a deletion two people can share a sort_order; without a tie-break their order
// on screen was whatever the database returned, and their rows could swap.
//
// Must match public.slot_roster() in migration 0032 (order by sort_order, name collate
// "C"): plain < on strings is code-point order, the same as collate "C" for any name
// outside the rare 4-byte characters.
export function compareRosterEntries(a, b) {
  if (a.sort !== b.sort) return a.sort - b.sort;
  if (a.name < b.name) return -1;
  if (a.name > b.name) return 1;
  return 0;
}

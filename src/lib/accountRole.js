// Which kind of signed-in account a Supabase user is.
//
// The clock tablet signs in with its own account, marked app_metadata.role =
// "tablet" (set by the owner; an account can't set its own app_metadata). It
// must never open the manager app: the database refuses it everything
// (migration 0034), so the hub would only look empty and broken.
//
// Mirrors api/_lib/account-role.js; accountRole.test.js keeps the two identical.

export function isTabletUser(user) {
  return !!user && user.app_metadata?.role === "tablet";
}

// A real manager: signed in, and not the tablet.
export function isManagerUser(user) {
  return !!user && !isTabletUser(user);
}

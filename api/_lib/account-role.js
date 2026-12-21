// Which kind of signed-in account a Supabase user is.
//
// The clock tablet signs in with its own account, marked app_metadata.role =
// "tablet" (set by the owner; an account can't set its own app_metadata). Every
// other signed-in account is a manager. Migration 0034 shuts the tablet out of
// every table; this keeps it out of the /api endpoints (email sends, Rail
// replies, polling), which run with the service key and would otherwise accept
// any signed-in user.
//
// Mirrors src/lib/accountRole.js (the app's login screen); a test keeps the two
// identical.

export function isTabletUser(user) {
  return !!user && user.app_metadata?.role === "tablet";
}

// A real manager: signed in, and not the tablet.
export function isManagerUser(user) {
  return !!user && !isTabletUser(user);
}

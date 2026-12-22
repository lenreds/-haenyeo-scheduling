import React, { useEffect, useState } from "react";
import { clockDb } from "./api.js";
import { isTabletUser } from "../lib/accountRole.js";
import ClockScreen from "./ClockScreen.jsx";

// Only the clock tablet's own account opens the clock. A manager's login is turned away
// here (and the database refuses it too), so a manager session is never left on the wall.
export default function ClockGate() {
  const [session, setSession] = useState(undefined); // undefined = still finding out
  const [offline, setOffline] = useState(false);

  useEffect(() => {
    let stopped = false;
    let timer;
    async function find() {
      const { data, error } = await clockDb.auth.getSession();
      if (stopped) return;
      // No answer isn't "signed out": keep trying rather than ask for the password.
      if (error && !data?.session && !error.status) {
        setOffline(true);
        timer = setTimeout(find, 5000);
        return;
      }
      setOffline(false);
      setSession(data?.session ?? null);
    }
    find();
    const { data: sub } = clockDb.auth.onAuthStateChange((event, s) => {
      if (event !== "INITIAL_SESSION") setSession(s);
    });
    return () => { stopped = true; clearTimeout(timer); sub.subscription.unsubscribe(); };
  }, []);

  if (offline) return <div className="ck-wait">No connection. Trying again…</div>;
  if (session === undefined) return null;
  if (!session || !isTabletUser(session.user)) return <TabletSignIn />;
  return <ClockScreen />;
}

function TabletSignIn() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setError("");
    setBusy(true);
    const { data, error: failed } = await clockDb.auth.signInWithPassword({ email: email.trim(), password });
    if (failed) setError(failed.message);
    else if (!isTabletUser(data.user)) {
      await clockDb.auth.signOut({ scope: "local" }); // this device only, not the manager's other ones
      setError("That's a manager login. This page only opens with the clock tablet's own login.");
    }
    setPassword("");
    setBusy(false);
  }

  return (
    <div className="ck-signin">
      <form onSubmit={submit}>
        <div className="ck-word">Haenyeo</div>
        <div className="ck-kicker">CLOCK TABLET SIGN IN</div>
        <label>Tablet email
          <input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </label>
        <label>Password
          <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </label>
        <button className="ck-go" type="submit" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
        {error && <p className="ck-error" role="alert">{error}</p>}
      </form>
    </div>
  );
}

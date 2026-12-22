// Try the clock tablet page on this computer, with no live database and no real account.
//
//   npm install --prefix <dir> @electric-sql/pglite        (once, anywhere outside the repo)
//   node tools/clockdev/server.mjs --pglite=<dir>
//   open http://localhost:5175/clock
//
// It runs the repo's real migrations in an in-memory Postgres with the live line-up, answers
// the few Supabase calls the page makes, and starts Vite pointed at itself. Everything is
// gone when it stops. Both logins exist only here:
//   tablet@clock.test / tablet-test       manager@clock.test / manager-test
//
// To move the clock, or change anything (localhost only):
//   curl -X POST localhost:5176/dev/now -d "2026-12-22 14:57"
//   curl -X POST localhost:5176/dev/sql -d "select name from staff"
//   curl -X POST localhost:5176/dev/down -d "on"           (pretend the connection is lost)
//   curl -X POST localhost:5176/dev/lose                   (save the next punch, but lose the answer)
import http from "node:http";
import { createServer } from "vite";

const flag = process.argv.find((a) => a.startsWith("--pglite="));
if (flag) process.env.PGLITE_DIR = flag.slice("--pglite=".length);
const { liveAfterStep2, saveWeek, SHIFTS } = await import("../dbtest/clock-fixture.mjs");
const { TABLET, MANAGER } = await import("../dbtest/supabase-stub.mjs");

const API = 5176;
const PAGE = 5175;
const USERS = {
  "tablet@clock.test": { password: "tablet-test", claims: { sub: "22222222-2222-2222-2222-222222222222", ...TABLET } },
  "manager@clock.test": { password: "manager-test", claims: MANAGER },
};

const db = await liveAfterStep2();
await saveWeek(db, "2026-12-28", { ...SHIFTS, Temo: ["BOH_STD", "OFF", "BOH_STD", "BOH_STD", "BOH_STD", "BOH_STD", "OFF"] });
await db.exec(`insert into schedule_weeks (week_start, section, published, published_at) values ('2026-12-21', 'FOH', true, now());
  insert into weekly_schedules (week_start, staff_id, weekday, shift_type)
  select '2026-12-21', s.id, d, coalesce((select o.code from role_shift_options o where o.role = s.role and not o.is_off order by md5(s.name || d || o.code) limit 1), 'OFF')
    from staff s, generate_series(0, 6) d
   where s.section = 'FOH' and s.active and (length(s.name) + d) % 3 <> 0;`);

// "Now" is real time plus an offset, so it keeps ticking after being moved.
async function setNow(local) {
  const { rows } = await db.query("select extract(epoch from ($1::timestamp at time zone 'America/New_York') - now())::float8 as s", [local]);
  await db.exec(`create or replace function public.clock_now() returns timestamptz language sql stable as $$ select now() + interval '${rows[0].s} seconds' $$;`);
}
await setNow("2026-12-22 14:52:00");

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const session = (u) => {
  const now = Math.floor(Date.now() / 1000);
  const user = { id: u.claims.sub, aud: "authenticated", role: "authenticated", email: u.claims.email, app_metadata: u.claims.app_metadata || {}, user_metadata: {}, created_at: "2026-12-22T00:00:00Z" };
  return { access_token: `${b64({ alg: "none", typ: "JWT" })}.${b64({ ...u.claims, exp: now + 3600 })}.x`, token_type: "bearer", expires_in: 3600, expires_at: now + 3600, refresh_token: u.claims.sub, user };
};

let line = Promise.resolve(); // one request at a time: it's a single connection
const inTurn = (fn) => (line = line.then(fn, fn));
let down = false;
let lose = false; // save the next punch, but never answer

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${API}`);
  const send = (status, body) => {
    res.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": `http://localhost:${PAGE}`, "access-control-allow-headers": "*, authorization, apikey, content-type, x-client-info, x-supabase-api-version, x-retry-count, prefer", "access-control-allow-methods": "*" });
    res.end(status === 204 ? undefined : JSON.stringify(body));
  };
  if (req.method === "OPTIONS") return send(204);
  let text = "";
  for await (const chunk of req) text += chunk;

  if (url.pathname === "/dev/down") { down = text === "on"; return send(200, { down }); }
  if (url.pathname === "/dev/lose") { lose = true; return send(200, { lose }); }
  if (url.pathname === "/dev/now") return inTurn(() => setNow(text)).then(() => send(200, { now: text }), (e) => send(400, { message: e.message }));
  if (url.pathname === "/dev/sql") return inTurn(() => db.query(text)).then((r) => send(200, r.rows), (e) => send(400, { message: e.message }));
  if (down) return req.socket.destroy();

  if (url.pathname === "/auth/v1/token") {
    const body = JSON.parse(text || "{}");
    const u = url.searchParams.get("grant_type") === "password"
      ? Object.entries(USERS).find(([email, x]) => email === body.email && x.password === body.password)?.[1]
      : Object.values(USERS).find((x) => x.claims.sub === body.refresh_token);
    return u ? send(200, session(u)) : send(400, { code: "invalid_credentials", message: "Invalid login credentials" });
  }
  if (url.pathname === "/auth/v1/logout") return send(204);
  const rpc = /^\/rest\/v1\/rpc\/(\w+)$/.exec(url.pathname);
  if (!rpc) return send(404, { message: `clockdev doesn't answer ${url.pathname}` });
  let claims;
  try { claims = JSON.parse(Buffer.from((req.headers.authorization || "").split(".")[1], "base64url")); } catch { return send(401, { message: "not signed in" }); }
  const args = JSON.parse(text || "{}");
  const names = Object.keys(args);
  if (!names.every((n) => /^\w+$/.test(n))) return send(400, { message: "bad argument name" });
  return inTurn(async () => {
    await db.exec("begin");
    try {
      await db.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
      await db.exec("set local role authenticated");
      const { rows } = await db.query(`select public.${rpc[1]}(${names.map((n, i) => `${n} => $${i + 1}`).join(", ")}) as out`, Object.values(args));
      await db.exec("commit");
      if (args.p_client_id) console.log(`${rpc[1]} ${args.p_client_id} ${lose ? "saved, reply lost" : "answered"}`);
      if (lose && args.p_client_id) { lose = false; return req.socket.destroy(); }
      return send(200, rows[0].out);
    } catch (e) {
      await db.exec("rollback");
      return send(e.code === "42501" ? 403 : 400, { code: e.code, message: e.message });
    }
  });
}).listen(API, "127.0.0.1");

// Set here, these win over any .env file, so the page can't reach the live database.
process.env.VITE_SUPABASE_URL = `http://localhost:${API}`;
process.env.VITE_SUPABASE_ANON_KEY = "clockdev";
const vite = await createServer({ server: { port: PAGE, strictPort: true } });
await vite.listen();
console.log(`Clock page: http://localhost:${PAGE}/clock   (stand-in database on ${API})`);

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { loadBoard, loadSchedule } from "./api.js";
import { TZ, clockTime, longDate, todayView, addDays, monthDay, weekdayShort, cellFor, minText } from "../lib/clockView.js";
import PinScreen from "./PinScreen.jsx";
import Confirmed from "./Confirmed.jsx";

const REFRESH_MS = 30 * 1000;
const IDLE_MS = 30 * 1000;
const UPDATE_CHECK_MS = 5 * 60 * 1000;
const WEEKS_EACH_WAY = 4; // as clock_schedule() allows

export default function ClockScreen() {
  const [board, setBoard] = useState(null);
  const [problem, setProblem] = useState(null);
  const [now, setNow] = useState(() => Date.now());
  const [section, setSection] = useState("boh");
  const [view, setView] = useState("today");
  const [week, setWeek] = useState(null); // null = this week
  const [showAll, setShowAll] = useState(false);
  const [personId, setPersonId] = useState(null);
  const [receipt, setReceipt] = useState(null);
  const offset = useRef(0); // server clock minus this device's clock
  const busy = useRef(false); // a punch is on its way

  const refresh = useCallback(async () => {
    const sent = Date.now();
    const { data, problem: failed } = await loadBoard();
    if (data) {
      offset.current = new Date(data.now).getTime() - (sent + Date.now()) / 2;
      setNow(Date.now() + offset.current);
      setBoard(data);
    }
    setProblem(failed || null);
  }, []);

  useEffect(() => {
    refresh();
    const tick = setInterval(() => setNow(Date.now() + offset.current), 1000);
    const again = setInterval(refresh, REFRESH_MS);
    const wake = () => { if (document.visibilityState === "visible") refresh(); };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", refresh);
    return () => {
      clearInterval(tick);
      clearInterval(again);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", refresh);
    };
  }, [refresh]);

  const home = useCallback(() => {
    setSection("boh"); setView("today"); setWeek(null); setShowAll(false); setPersonId(null);
  }, []);

  // Back to Today after 30 seconds with no taps.
  useEffect(() => {
    let timer;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { if (busy.current) arm(); else home(); }, IDLE_MS);
    };
    arm();
    window.addEventListener("pointerdown", arm);
    window.addEventListener("keydown", arm);
    return () => { clearTimeout(timer); window.removeEventListener("pointerdown", arm); window.removeEventListener("keydown", arm); };
  }, [home]);

  const atHome = section === "boh" && view === "today" && !personId && !receipt;
  useNewVersion(atHome);

  const tz = board?.time_zone || TZ;
  const today = useMemo(() => (board ? todayView(board, now) : null), [board, now]);
  const person = personId && board?.people.find((p) => p.id === personId);

  let body;
  if (receipt) {
    body = <Confirmed receipt={receipt} tz={tz} onClose={() => { setReceipt(null); home(); }} />;
  } else if (!board) {
    body = <p className="ck-note">{problem ? "Can't load the clock yet." : "Loading…"}</p>;
  } else if (person) {
    body = (
      <PinScreen
        key={person.id} person={person} shift={board.lineup.find((l) => l.id === person.id)} tz={tz} busyRef={busy}
        onCancel={() => setPersonId(null)} onChanged={refresh}
        onDone={(r) => { setReceipt(r); setPersonId(null); refresh(); }}
      />
    );
  } else if (view === "week") {
    body = <WeekView section={section} thisWeek={board.week_start} week={week || board.week_start} onWeek={setWeek} />;
  } else if (section === "foh") {
    body = <TodayFoh week={board.week_start} today={board.today} />;
  } else {
    body = <TodayBoh v={today} showAll={showAll} onShowAll={() => setShowAll((s) => !s)} onPick={setPersonId} />;
  }

  const busyScreen = !!person || !!receipt;
  return (
    <div className="ck">
      <header className="ck-head">
        <div>
          <div className="ck-word">Haenyeo</div>
          <div className="ck-kicker">{busyScreen ? "STAFF TIME CLOCK" : section === "boh" ? "BACK OF HOUSE" : "FRONT OF HOUSE"}</div>
        </div>
        {!busyScreen && (
          <div className="ck-switches">
            <Switch label="Team" value={section} onChange={(s) => { setSection(s); setShowAll(false); }} options={[["boh", "BOH"], ["foh", "FOH"]]} />
            <Switch label="Days shown" value={view} onChange={(v) => { setView(v); setWeek(null); }} options={[["today", "Today"], ["week", "This week"]]} />
          </div>
        )}
        <div className="ck-clock">
          <div className="ck-time">{board ? clockTime(now, tz) : ""}</div>
          <div className="ck-date">{board ? longDate(now, tz) : ""}</div>
        </div>
      </header>
      {problem && (
        <div className="ck-banner" role="alert">
          {problem === "network"
            ? "No connection — clocking in and out isn't working. Tell a manager so they can write down your time."
            : "The clock can't reach the schedule. Tell a manager."}
        </div>
      )}
      <main className="ck-main">{body}</main>
    </div>
  );
}

function Switch({ label, value, options, onChange }) {
  return (
    <div className="ck-switch" role="group" aria-label={label}>
      {options.map(([v, text]) => (
        <button key={v} type="button" aria-pressed={v === value} onClick={() => onChange(v)}>{text}</button>
      ))}
    </div>
  );
}

/* ---- Today: back of house ---- */

function TodayBoh({ v, showAll, onShowAll, onPick }) {
  const working = v.rows.length;
  return (
    <div className="ck-today">
      <section className="ck-left">
        <div className="ck-bar"><span>Tap your name to clock in or out</span><b>{v.inCount} on the clock</b></div>
        {v.tiles.length === 0 && <p className="ck-note">Nobody who clocks in is on today's schedule.</p>}
        <div className="ck-tiles">{v.tiles.map((t) => <Tile key={t.id} t={t} onPick={onPick} />)}</div>
        {showAll && (
          <>
            <div className="ck-bar ck-bar-more"><span>Everyone else — a manager approves the extra shift</span></div>
            {v.others.length === 0
              ? <p className="ck-note">Everyone who clocks in is already above.</p>
              : <div className="ck-tiles">{v.others.map((t) => <Tile key={t.id} t={t} onPick={onPick} />)}</div>}
          </>
        )}
        <div className="ck-foot">
          <span>Not on today's list?</span>
          <button type="button" className="ck-ghost" aria-expanded={showAll} onClick={onShowAll}>{showAll ? "Hide the rest" : "Show all staff"}</button>
        </div>
      </section>
      <section className="ck-right">
        <div className="ck-bar"><span><strong>Today's line-up</strong> · {working} scheduled</span></div>
        {working === 0 ? <p className="ck-note">Nobody is on today's schedule.</p> : <Timeline v={v} />}
        <div className="ck-legend"><i className="in" />Clocked in<i className="soon" />Coming up<i className="late" />Late, not in yet</div>
      </section>
    </div>
  );
}

function Tile({ t, onPick }) {
  return (
    <button type="button" className={`ck-tile ${t.status}${t.alert ? " alert" : ""}`} onClick={() => onPick(t.id)}>
      <span className="ck-face" aria-hidden="true">{t.name[0]}</span>
      <span className="ck-who"><b>{t.name}</b><small>{t.status === "in" && <i className="ck-dot" />}{t.sub}</small></span>
    </button>
  );
}

function Timeline({ v }) {
  const pct = (m) => `${((m - v.from) / (v.to - v.from)) * 100}%`;
  return (
    <div className="ck-line">
      <div className="ck-scale" aria-hidden="true">
        {v.ticks.map((m) => <span key={m} className={m === v.from ? "first" : m === v.to ? "last" : ""} style={{ left: pct(m) }}>{minText(m, "tight")}{m % 1440 < 720 ? "a" : "p"}</span>)}
      </div>
      <div className="ck-rows">
        {v.rows.map((r) => (
          <div className="ck-row" key={r.id}>
            <div className="ck-name"><b>{r.name}</b><small>{r.station}</small></div>
            <div className="ck-track">
              {r.span
                ? <div className={`ck-shift ${r.status}`} style={{ left: pct(r.span.start), width: `calc(${pct(r.span.end)} - ${pct(r.span.start)})` }}><span>{r.text}</span></div>
                : <div className={`ck-shift open ${r.status}`}><span>{r.text}</span></div>}
            </div>
          </div>
        ))}
        {v.showNow && (
          <div className="ck-nowlane" aria-hidden="true">
            <div className="ck-now" style={{ left: pct(v.nowMin) }}><em>now {minText(v.nowMin)}</em></div>
          </div>
        )}
      </div>
    </div>
  );
}

/* ---- schedules, read-only ---- */

// One week, kept fresh while it is on screen.
function useSchedule(section, week) {
  const [got, setGot] = useState({});
  const key = `${section} ${week}`;
  useEffect(() => {
    let stopped = false;
    const load = async () => {
      const { data } = await loadSchedule(section, week);
      if (stopped) return;
      setGot((g) => (data?.ok ? { ...g, [key]: data } : g[key] ? g : { ...g, [key]: { failed: true } }));
    };
    load();
    const t = setInterval(load, REFRESH_MS);
    return () => { stopped = true; clearInterval(t); };
  }, [section, week, key]);
  return got[key] || null;
}

function TodayFoh({ week, today }) {
  const s = useSchedule("foh", week);
  if (!s) return <p className="ck-note">Loading…</p>;
  if (s.failed) return <p className="ck-note">Can't load the schedule right now.</p>;
  if (s.state !== "published") return <p className="ck-note">This week's front-of-house schedule isn't published yet.</p>;
  const on = s.rows.map((r) => ({ name: r.name, role: r.role, day: r.days.find((d) => d.day === today) })).filter((r) => r.day && !r.day.off);
  const roles = [...new Set(on.map((r) => r.role))];
  return (
    <div className="ck-foh">
      <div className="ck-bar"><span><strong>Front of house today</strong> · {on.length} scheduled</span><span>View only</span></div>
      {on.length === 0 && <p className="ck-note">Nobody is on today's schedule.</p>}
      {roles.map((role) => (
        <div key={role} className="ck-role">
          <h2>{role}</h2>
          <div className="ck-cards">{on.filter((r) => r.role === role).map((r) => <div className="ck-card" key={r.name}><b>{r.name}</b><small>{r.day.label}</small></div>)}</div>
        </div>
      ))}
    </div>
  );
}

function WeekView({ section, thisWeek, week, onWeek }) {
  const s = useSchedule(section, week);
  const days = Array.from({ length: 7 }, (_, i) => addDays(week, i));
  const can = (n) => Math.abs((new Date(addDays(week, n * 7)) - new Date(thisWeek)) / 864e5) <= WEEKS_EACH_WAY * 7;
  const name = `the week of ${monthDay(week)}`;
  let empty = null;
  if (!s) empty = "Loading…";
  else if (s.failed) empty = "Can't load the schedule right now.";
  else if (s.state === "not_published") empty = `The front-of-house schedule for ${name} isn't published yet.`;
  else if (s.state === "not_set") empty = `The schedule for ${name} isn't set yet.`;
  else if (!s.rows.length) empty = "Nobody is on this schedule.";
  return (
    <div className="ck-week">
      <div className="ck-weekbar">
        <h1>Week of {monthDay(week)} <small>Mon – Sun</small></h1>
        <button type="button" className="ck-arrow" aria-label="Week before" disabled={!can(-1)} onClick={() => onWeek(addDays(week, -7))}>‹</button>
        <button type="button" className="ck-arrow" aria-label="Week after" disabled={!can(1)} onClick={() => onWeek(addDays(week, 7))}>›</button>
      </div>
      {empty ? <p className="ck-note">{empty}</p> : (
        <>
          <div className="ck-gridwrap">
            <table className="ck-grid">
              <thead><tr><th aria-label="Name" />{days.map((d) => <th key={d} className={d === s.today ? "now" : ""} scope="col">{weekdayShort(d)}<small>{Number(d.slice(8))}</small></th>)}</tr></thead>
              <tbody>
                {s.rows.map((r) => (
                  <tr key={r.name}>
                    <th scope="row">{r.name}<small>{r.role || r.groups.map((g) => ({ boh: "BOH", kitchen: "Kitchen", management: "Management" })[g]).join(" · ")}</small></th>
                    {r.days.map((d) => {
                      const c = section === "foh" && !d.off ? { text: d.label, kind: "on" } : cellFor(d);
                      return <td key={d.day} className={`${c.kind}${d.day === s.today ? " now" : ""}`}>{c.text}{c.note && <small>{c.note}</small>}</td>;
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="ck-weekfoot">
            <span>{section === "boh" ? "CL = close · " : "FC = first cut · SC = second cut · CL = close · "}RO = requested off · — = off</span>
            <WeekState state={s.state} future={week > thisWeek} />
          </div>
        </>
      )}
    </div>
  );
}

function WeekState({ state, future }) {
  if (state === "published") return <span><b className="ck-pub">● Published</b> · updates by itself when the schedule changes</span>;
  if (state === "usual") return <span>The usual week — this week hasn't been saved yet</span>;
  return <span>{future ? "Not published yet — it can still change" : "As last saved in the app"}</span>;
}

/* ---- new versions ---- */

// The tablet stays open for weeks. When a newer version is live it reloads by itself, but
// only from the name screen, never while someone is using it. (Dev server: no hashed
// bundle in the page, so this does nothing.)
const BUNDLE_RE = /\/assets\/clock-[\w-]+\.js/;
function useNewVersion(atHome) {
  const home = useRef(atHome);
  home.current = atHome;
  useEffect(() => {
    const el = [...document.querySelectorAll("script[src]")].find((s) => BUNDLE_RE.test(s.getAttribute("src")));
    const mine = el?.getAttribute("src").match(BUNDLE_RE)[0];
    if (!mine) return undefined;
    const t = setInterval(async () => {
      try {
        const res = await fetch("/clock", { cache: "no-store" });
        const live = res.ok && (await res.text()).match(BUNDLE_RE)?.[0];
        if (live && live !== mine && home.current) window.location.reload();
      } catch { /* no connection: next time */ }
    }, UPDATE_CHECK_MS);
    return () => clearInterval(t);
  }, []);
}

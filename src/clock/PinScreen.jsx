import React, { useEffect, useRef, useState } from "react";
import { sendPunch, sendNewPin } from "./api.js";
import { clockTime, shiftText, stationOf, shortTime, refusalText } from "../lib/clockView.js";

const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];

// One person: enter the PIN, then Clock In or Clock Out. With no PIN yet, choose one
// (entered twice) and be clocked in with it.
export default function PinScreen({ person, shift, tz, busyRef, onCancel, onChanged, onDone }) {
  const isIn = !!person.in_since;
  const [making, setMaking] = useState(!person.pin_set);
  const [first, setFirst] = useState(null); // the new PIN, once entered
  const [pin, setPin] = useState("");
  const [message, setMessage] = useState(null);
  const [sending, setSending] = useState(false);
  // The ID of this tap. Kept if there was no answer, so trying again can't record two.
  const attempt = useRef(null);

  const full = pin.length === 4;

  function press(k) {
    if (sending || pin.length >= 4) return;
    setMessage(null);
    const next = pin + k;
    if (making && !first && next.length === 4) { setFirst(next); setPin(""); return; }
    if (making && first && next.length === 4 && next !== first) {
      setFirst(null); setPin("");
      setMessage({ bad: true, text: "Those two didn't match. Choose a PIN again." });
      return;
    }
    setPin(next);
  }
  function back() {
    if (sending) return;
    setMessage(null);
    if (pin) setPin(pin.slice(0, -1));
    else if (first) setFirst(null);
  }

  useEffect(() => {
    const onKey = (e) => {
      if (/^[0-9]$/.test(e.key)) press(e.key);
      else if (e.key === "Backspace") back();
      else if (e.key === "Escape" && !sending) onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  async function send(action) {
    if (sending || !full) return;
    const kind = making ? "new" : action;
    if (attempt.current?.kind !== kind) attempt.current = { kind, id: crypto.randomUUID() };
    setSending(true);
    setMessage(null);
    busyRef.current = true;
    const { data, problem } = making
      ? await sendNewPin(person.id, pin, attempt.current.id)
      : await sendPunch(person.id, pin, action, attempt.current.id);
    busyRef.current = false;
    setSending(false);
    if (problem) {
      setMessage({ bad: true, text: problem === "network" ? "No connection. Try again, or tell a manager." : refusalText(null) });
      return; // the PIN stays, so trying again is one tap
    }
    attempt.current = null;
    if (data.ok) { onDone(data); return; }

    setPin("");
    if (data.pin_saved) {
      setMaking(false); setFirst(null);
      setMessage(data.error === "already_in"
        ? { text: "PIN saved. Enter it to clock out." }
        : { bad: true, text: `PIN saved. ${refusalText(data, person.name, tz)}` });
    } else if (data.error === "no_pin") {
      setMaking(true); setFirst(null);
      setMessage({ text: "You don't have a PIN yet. Choose one." });
    } else {
      if (data.error === "pin_exists") { setMaking(false); setFirst(null); }
      setMessage({ bad: true, text: refusalText(data, person.name, tz) });
    }
    onChanged();
  }

  const prompt = !making ? "Enter your PIN" : !first ? "Choose a 4-digit PIN only you know" : "Enter it again";
  return (
    <div className="ck-pin">
      <div className="ck-pin-who">
        <div className="ck-face big" aria-hidden="true">{person.name[0]}</div>
        <h1>{person.name}</h1>
        <p className="ck-sched">
          {isIn ? `In since ${shortTime(person.in_since, tz)}`
            : person.auto_out_at ? `You were clocked out automatically at ${clockTime(person.auto_out_at, tz)}. Tell a manager the real time.`
            : shift ? `Scheduled: ${[stationOf(shift.label, shift.group), shift.start && shiftText(shift)].filter(Boolean).join(" · ")}`
              : "Not on today's schedule — a manager will check this shift"}
        </p>
        <p className="ck-prompt">{prompt}</p>
        <div className="ck-dots" role="img" aria-label={`${pin.length} of 4 digits entered`}>
          {[0, 1, 2, 3].map((i) => <i key={i} className={i < pin.length ? "on" : ""} />)}
        </div>
        <p className={`ck-msg${message?.bad ? " bad" : ""}`} role="status">{sending ? "One moment…" : message?.text}</p>
        {making ? (
          <button type="button" className="ck-go" disabled={!first || !full || sending} onClick={() => send("in")}>
            {isIn ? "Save PIN" : "Save PIN and clock in"}
          </button>
        ) : (
          <div className="ck-actions">
            <button type="button" className="ck-go" disabled={isIn || !full || sending} onClick={() => send("in")}>Clock In</button>
            <button type="button" className="ck-go out" disabled={!isIn || !full || sending} onClick={() => send("out")}>Clock Out</button>
          </div>
        )}
      </div>
      <div className="ck-pad">
        {KEYS.map((k) => <button key={k} type="button" onClick={() => press(k)}>{k}</button>)}
        <button type="button" className="plain" disabled={sending} onClick={onCancel}>Cancel</button>
        <button type="button" onClick={() => press("0")}>0</button>
        <button type="button" className="plain" aria-label="Delete the last digit" onClick={back}>⌫</button>
      </div>
    </div>
  );
}

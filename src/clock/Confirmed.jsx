import React, { useEffect, useRef } from "react";
import { clockTime, hoursText, stationOf } from "../lib/clockView.js";

// "You're in, Jason." Goes back to the names by itself; a tap goes back sooner. Only the
// person who just entered their PIN sees these hours, and only their own.
export default function Confirmed({ receipt: r, tz, onClose }) {
  const unscheduled = r.reasons.includes("not_scheduled") && r.action === "in";
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const t = setTimeout(() => close.current(), unscheduled ? 5000 : 3000);
    return () => clearTimeout(t);
  }, [unscheduled]);

  const isIn = r.action === "in";
  const worked = Math.floor((new Date(r.at) - new Date(r.clock_in)) / 60000);
  const { minutes, shifts, planned } = r.week;
  return (
    <button type="button" className="ck-done" onClick={onClose}>
      <svg className="ck-check" viewBox="0 0 80 80" aria-hidden="true"><circle cx="40" cy="40" r="38" /><path d="M27 41l9 9 18-19" /></svg>
      <span className="ck-done-title" role="status">You're <em>{isIn ? "in" : "out"}</em>, {r.name}</span>
      <span className="ck-done-time">{isIn ? `Clocked in ${clockTime(r.at, tz)}` : `Clocked out ${clockTime(r.at, tz)} · ${hoursText(worked)} this shift`}</span>
      <span className="ck-facts">
        <span><small>This week</small>{hoursText(minutes)}</span>
        <span><small>Shifts</small>{planned >= shifts ? `${shifts} of ${planned}` : shifts}</span>
        {r.shift && <span><small>Station</small>{stationOf(r.shift.label, r.shift.group)}</span>}
      </span>
      {unscheduled && <span className="ck-done-flag">You're not on today's schedule, so a manager will check this shift.</span>}
      <span className="ck-done-help">Wrong button? Tell a manager — they can fix it on the timesheet.</span>
    </button>
  );
}

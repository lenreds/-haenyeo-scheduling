// The clock tablet's connection. It signs in with its own account and keeps that session
// in its own slot (storageKey), so opening /clock never signs anyone in or out of the
// manager app on the same device, and the other way round.
import { createClient } from "@supabase/supabase-js";

export const clockDb = createClient(import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_SUPABASE_ANON_KEY, {
  auth: { storageKey: "hmng-clock-auth", detectSessionInUrl: false },
});

const TIMEOUT_MS = 8000;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Which tablet a punch came from: made once per device.
function deviceId() {
  try {
    let id = localStorage.getItem("hmng-clock-device");
    if (!id) {
      id = `tablet-${crypto.randomUUID().slice(0, 8)}`;
      localStorage.setItem("hmng-clock-device", id);
    }
    return id;
  } catch {
    return "tablet";
  }
}

// Calls one clock function. Returns { data } or { problem: "network" | "server" }.
// Every call may safely be sent twice: reads change nothing, and a punch carries its own
// ID, so a repeat finds the first one instead of making another (0035).
async function call(fn, args, tries) {
  for (let i = 1; ; i++) {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), TIMEOUT_MS);
    const { data, error, status } = await clockDb.rpc(fn, args).abortSignal(stop.signal);
    clearTimeout(timer);
    if (!error) return { data };
    const network = !status || status >= 500 || status === 408 || status === 429;
    if (!network || i >= tries) {
      console.warn(`${fn}: ${error.message}`);
      return { problem: network ? "network" : "server" };
    }
    await wait(1200);
  }
}

export const loadBoard = () => call("clock_board", {}, 1);
export const loadSchedule = (section, week) => call("clock_schedule", { p_section: section, p_week: week }, 1);
export const sendPunch = (staff, pin, action, clientId) =>
  call("clock_punch", { p_staff: staff, p_pin: pin, p_action: action, p_client_id: clientId, p_device: deviceId() }, 3);
export const sendNewPin = (staff, pin, clientId) =>
  call("clock_set_pin", { p_staff: staff, p_pin: pin, p_client_id: clientId, p_device: deviceId() }, 3);

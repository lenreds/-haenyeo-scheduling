import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { refuseAuthBypassInBuilds } from "./vite.config.js";

// The clock tablet's page (clock.html -> /clock, see vercel.json), built in its own pass
// after the manager app and into the same dist folder. Separate on purpose: the manager
// app's bundle comes out exactly as it would without this page, and the tablet never
// downloads the manager app.
export default defineConfig(({ command, mode }) => {
  refuseAuthBypassInBuilds(command, mode);
  return {
    plugins: [react()],
    build: { emptyOutDir: false, rollupOptions: { input: { clock: "clock.html" } } },
  };
});

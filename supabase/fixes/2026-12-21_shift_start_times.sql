-- Clock-In round 1: start (and end) times for BOH and Kitchen shifts.
-- Run in the Supabase SQL editor AFTER migration 0033. Safe to run again after editing.
-- Emails nobody. Changes only the new start_time / end_time columns.
--
-- Why: the 5-minute early clock-in rule measures from a shift's start time. Until a shift
-- has one, early clock-ins are recorded but never blocked. Shift labels can't be relied on
-- for this ("3p – Close", station codes), so the times are set here, once, by hand.
--
-- How: edit the times below (24-hour, 'HH:MM'), delete any line you don't want, run.
--   start_time  when the shift starts
--   end_time    when it ends; null = "close" (the tablet timeline then uses the
--               per-day close time in clock_settings)
--
-- DRAFT 2026-12-21: the times below are read from each shift's label in the app's code.
-- The live list may have more codes (e.g. Kitchen stations) — step 1's read-only check
-- lists them; they get added here before this is run.

update public.role_shift_options set start_time = '15:00', end_time = null    where role = 'BOH'     and code = 'BOH_STD';   -- 3p – Close
update public.role_shift_options set start_time = '12:00', end_time = '20:00' where role = 'BOH'     and code = 'MID_12_8';  -- 12p – 8p
update public.role_shift_options set start_time = '09:00', end_time = '17:00' where role = 'BOH'     and code = 'BOH_AM';    -- 9a – 5p (retired)
update public.role_shift_options set start_time = '15:00', end_time = null    where role = 'Kitchen' and code = 'KITCHEN';   -- 3p – Close (retired; "Yes" for Jenny/Ajuma)
update public.role_shift_options set start_time = '12:00', end_time = '20:00' where role = 'Kitchen' and code = 'MID_12_8';  -- 12p – 8p

-- Check (read-only): every BOH / Kitchen shift and its times. Empty start = not blocked.
select role, code, label, start_time, end_time, is_off, retired
  from public.role_shift_options
 where role in ('BOH', 'Kitchen')
 order by role, sort_order;

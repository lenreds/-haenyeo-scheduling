-- Clock-In round 1: start (and end) times for BOH and Kitchen shifts.
-- Run in the Supabase SQL editor AFTER migration 0033. Safe to run again after editing.
-- Emails nobody. Changes only the new start_time / end_time columns.
--
-- Why: the 5-minute early clock-in rule measures from a shift's start time. Until a shift
-- has one, early clock-ins are recorded but never blocked. Shift labels can't be relied on
-- for this ("3p – Close", station names), so the times are set here, once, by hand.
--
-- How: edit the times below (24-hour, 'HH:MM'), delete any line you don't want, run.
--   start_time  when the shift starts
--   end_time    when it ends; null = "close" (the tablet timeline then uses the
--               per-day close time in clock_settings)
--
-- Codes: the live list of 21 Dec 2026. Lines that are switched on take the time from the
-- shift's own label. The station shifts (Grill, Dishes, Hot, Cold …) have no time in their
-- label: they are switched off ("-- " in front) until Leno fills in the time and removes
-- the "-- ". Off / RO / "???" shifts get no time.

-- BOH: times from the labels
update public.role_shift_options set start_time = '15:00', end_time = null    where role = 'BOH' and code = 'BOH_STD';     -- 3p – Close
update public.role_shift_options set start_time = '12:00', end_time = '20:00' where role = 'BOH' and code = 'MID_12_8';    -- 12p – 8p
update public.role_shift_options set start_time = '09:00', end_time = '14:00' where role = 'BOH' and code = 'BOH_9AM2PM';  -- 9am - 2pm
update public.role_shift_options set start_time = '12:00', end_time = null    where role = 'BOH' and code = 'BOH_12PMCL';  -- 12pm-Cl
update public.role_shift_options set start_time = '14:00', end_time = null    where role = 'BOH' and code = 'BOH_2PMCL';   -- 2pm-CL
update public.role_shift_options set start_time = '09:00', end_time = '17:00' where role = 'BOH' and code = 'BOH_AM';      -- 9a – 5p (retired, still on weeks to 28 Dec)

-- BOH stations: Leno to fill in
-- update public.role_shift_options set start_time = '__:__', end_time = null where role = 'BOH' and code = 'BOH_GRILL';      -- Grill
-- update public.role_shift_options set start_time = '__:__', end_time = null where role = 'BOH' and code = 'BOH_DISHES';     -- Dishes
-- update public.role_shift_options set start_time = '__:__', end_time = null where role = 'BOH' and code = 'BOH_GRILLPREP';  -- Grill/Prep
-- update public.role_shift_options set start_time = '__:__', end_time = null where role = 'BOH' and code = 'BOH_DISHPREP';   -- Dish/Prep

-- Kitchen: times from the labels
update public.role_shift_options set start_time = '15:00', end_time = null where role = 'Kitchen' and code = 'KITCHEN';           -- 3p – Close (retired, but on every week to 28 Dec)
update public.role_shift_options set start_time = '15:00', end_time = null where role = 'Kitchen' and code = 'KITCHEN_3PMCOLD';   -- 3pm Cold
update public.role_shift_options set start_time = '15:00', end_time = null where role = 'Kitchen' and code = 'KITCHEN_3PMGRILL';  -- 3pm Grill
update public.role_shift_options set start_time = '15:00', end_time = null where role = 'Kitchen' and code = 'KITCHEN_3PMHOT';    -- 3pm Hot
update public.role_shift_options set start_time = '14:00', end_time = null where role = 'Kitchen' and code = 'KITCHEN_2PMCLOSE';  -- 2pm- Close

-- Kitchen stations: Leno to fill in
-- update public.role_shift_options set start_time = '__:__', end_time = null where role = 'Kitchen' and code = 'KITCHEN_HOT';        -- Hot
-- update public.role_shift_options set start_time = '__:__', end_time = null where role = 'Kitchen' and code = 'KITCHEN_COLD';       -- Cold
-- update public.role_shift_options set start_time = '__:__', end_time = null where role = 'Kitchen' and code = 'KITCHEN_GRILL';      -- Grill
-- update public.role_shift_options set start_time = '__:__', end_time = null where role = 'Kitchen' and code = 'KITCHEN_EXPO';       -- Expo
-- update public.role_shift_options set start_time = '__:__', end_time = null where role = 'Kitchen' and code = 'KITCHEN_PREP';       -- Prep
-- update public.role_shift_options set start_time = '__:__', end_time = null where role = 'Kitchen' and code = 'KITCHEN_FLOATER';    -- Floater
-- update public.role_shift_options set start_time = '__:__', end_time = null where role = 'Kitchen' and code = 'KITCHEN_YES';        -- Yes
-- update public.role_shift_options set start_time = '__:__', end_time = null where role = 'Kitchen' and code = 'KITCHEN_COLDEXPO';   -- Cold+Expo
-- update public.role_shift_options set start_time = '__:__', end_time = null where role = 'Kitchen' and code = 'KITCHEN_HOTGRILL';   -- Hot+ Grill
-- update public.role_shift_options set start_time = '__:__', end_time = null where role = 'Kitchen' and code = 'KITCHEN_COLDGRILL';  -- Cold + Grill

-- Check (read-only): every BOH / Kitchen shift and its times. Empty start = not blocked.
select role, code, label, start_time, end_time, is_off, retired
  from public.role_shift_options
 where role in ('BOH', 'Kitchen')
 order by role, sort_order;

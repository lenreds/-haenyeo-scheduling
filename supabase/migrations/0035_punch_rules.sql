-- Migration 0035: the punch rules (Clock-In round 1, step 3).
-- Run in the Supabase SQL editor AFTER 0031–0034. Emails nobody; changes no schedule, no
-- staff record and no existing punch. Idempotent — safe to run more than once.
--
-- Everything the clock tablet can do goes through four functions. Each one refuses any
-- account that isn't the tablet, and the tablet still can't read a single table (0034):
--   clock_board()       today: who can clock in, who's in, today's line-up
--   clock_schedule()    one week's schedule, read-only. BOH/Kitchen: as last saved, published
--                       or not. FOH: published weeks only.
--   clock_punch()       clock in / out with a PIN
--   clock_set_pin()     first PIN (only when the person has none), then clocks them in
-- What it never hands out: emails, phones, legal names, rates, PIN hashes, other people's
-- hours, notes, requests, tip sheets.
--
-- And these for managers (the Timesheet of step 5 uses them; each refuses the tablet):
--   punch_save()  punch_delete()  punch_resolve()  — a reason is required, and the old and
--                       new values go to punch_edits in the same transaction
--   clock_reset_pin()   clears a PIN; the person makes a new one at their next clock-in
--   clock_close_overdue()  the automatic clock-out (0036 runs it every 5 minutes; the
--                       tablet's board runs it too, so nothing depends on the scheduler)
--
-- The rules:
--   - Times are the server's, to the second, never rounded. The tablet's own clock is
--     never used.
--   - Early: from early_window_minutes (5) before the scheduled start. Earlier is refused
--     and says from when. Not applied to staff_clock.no_early_limit (Hector), or when the
--     shift has no start time yet.
--   - Not on today's schedule: allowed, flagged (not_scheduled).
--   - A second clock-in on the same day: allowed, flagged (second_punch).
--   - The first punch after someone makes their own PIN: flagged once (first_pin).
--   - Nobody can be in twice. Wrong PINs lock that name (5 tries, 5 minutes; clock_settings).
--   - Open past the auto clock-out time (midnight): closed at exactly that time, flagged
--     (auto_clockout).
--
-- "Scheduled" is decided the way Set Schedule shows it: the person's row in the BOH / Kitchen /
-- Management grid, from the saved week, else from the template if that week was never saved;
-- then a dated change (approved day off, swap, day-of change) wins. A shift marked "Counts as
-- off", RO and an open coverage gap are not working.

/* ---------------------------------------------------------------- columns ---- */

-- The clock-out needs its own device-made ID: a repeated "clock out" (lost reply, offline
-- re-upload) must find the first one instead of failing.
alter table public.time_punches add column if not exists out_client_id uuid;
create unique index if not exists time_punches_out_client on public.time_punches (out_client_id) where out_client_id is not null;
comment on column public.time_punches.out_client_id is
  'Made by the device for the clock-out (0035). client_id is the clock-in''s.';
comment on column public.time_punches.review_reasons is
  'Why it needs review: not_scheduled, second_punch, first_pin, auto_clockout, offline_pin_mismatch, offline_no_pin, clock_skew.';

alter table public.staff_pins add column if not exists reset_at timestamptz;
alter table public.staff_pins add column if not exists reset_by uuid;
comment on column public.staff_pins.reset_by is 'The manager who last reset this PIN (auth user id).';

-- 0033's guard, plus: a clock-out's device ID can't be changed once set (marked line).
create or replace function public.time_punches_guard()
returns trigger
language plpgsql
as $$
begin
  if coalesce(current_setting('hmng.punch_audit', true), '') = 'on' then
    if tg_op = 'DELETE' then
      raise exception 'time_punches: punches are never deleted — mark them deleted instead' using errcode = 'restrict_violation';
    end if;
    new.updated_at := now();
    return new;
  end if;

  if tg_op = 'DELETE' then
    raise exception 'time_punches: punches are never deleted — use the Timesheet (it marks them deleted and logs why)'
      using errcode = 'restrict_violation';
  end if;

  if new.id is distinct from old.id
     or new.client_id is distinct from old.client_id
     or new.staff_id is distinct from old.staff_id
     or new.clock_in is distinct from old.clock_in
     or new.source is distinct from old.source
     or new.device_id is distinct from old.device_id
     or new.created_at is distinct from old.created_at
     or (old.clock_out is not null and new.clock_out is distinct from old.clock_out)
     or (old.out_source is not null and new.out_source is distinct from old.out_source)
     or (old.clock_out is not null and new.out_client_id is distinct from old.out_client_id) -- 0035
     or new.deleted_at is distinct from old.deleted_at
     or new.deleted_by is distinct from old.deleted_by
     or (old.needs_review and not new.needs_review)
     or new.reviewed_at is distinct from old.reviewed_at
     or new.reviewed_by is distinct from old.reviewed_by
     or not (old.review_reasons <@ new.review_reasons) then
    raise exception 'time_punches: a recorded punch changes only through the Timesheet, which logs who, why and the old value (punch %)', old.id
      using errcode = 'check_violation';
  end if;
  new.updated_at := now();
  return new;
end
$$;

/* ------------------------------------------------- time, in one place ---- */

-- "Now" for every rule below. One function so the tests can set the time.
create or replace function public.clock_now()
returns timestamptz
language sql
stable
as $$ select now() $$;

create or replace function public.clock_local_date(p_at timestamptz)
returns date
language sql
stable
set search_path = public, pg_temp
as $$ select (p_at at time zone (select time_zone from clock_settings))::date $$;

create or replace function public.clock_monday(p_day date)
returns date
language sql
immutable
as $$ select date_trunc('week', p_day::timestamp)::date $$;

-- When an open punch closes by itself: the first auto clock-out time after the clock-in.
-- Worked out in local time, so the two clock-change nights come out right.
create or replace function public.clock_cutoff(p_in timestamptz)
returns timestamptz
language sql
stable
set search_path = public, pg_temp
as $$
  select case when ((d + c.auto_clockout_time) at time zone c.time_zone) > p_in
              then ((d + c.auto_clockout_time) at time zone c.time_zone)
              else ((d + 1 + c.auto_clockout_time) at time zone c.time_zone) end
    from clock_settings c, lateral (select (p_in at time zone c.time_zone)::date as d) x;
$$;

/* ------------------------------------------- who, and what they're on ---- */

-- Who may clock in. BOH and Kitchen people unless switched off (staff_clock.on_clock);
-- someone only on the Management grid is on the list only if switched on. FOH never: a
-- midnight clock-out would cut their shifts short. Anyone still clocked in is included
-- whatever changed on the Staff tab since, so they can always clock out.
create or replace function public.clock_people()
returns table (staff_id uuid, staff_name text, on_clock boolean, no_early_limit boolean)
language sql
stable
set search_path = public, pg_temp
as $$
  select s.id, s.name,
         s.active and count(r.role) > 0 and coalesce(c.on_clock, bool_or(r.role in ('BOH', 'Kitchen'))),
         coalesce(c.no_early_limit, false)
    from staff s
    left join staff_roles r on r.staff_id = s.id and r.role in ('BOH', 'Kitchen', 'Management')
    left join staff_clock c on c.staff_id = s.id
   where r.role is not null
      or exists (select 1 from time_punches t where t.staff_id = s.id and t.clock_out is null and t.deleted_at is null)
   group by s.id, s.name, s.active, c.on_clock, c.no_early_limit;
$$;

-- One week of the BOH / Kitchen / Management grids: one row per person per day.
create or replace function public.clock_grid_days(p_week date)
returns table (staff_id uuid, staff_name text, group_key text, slot_index integer, day date,
               code text, label text, working boolean, off_kind text, start_time time, end_time time)
language sql
stable
set search_path = public, pg_temp
as $$
  with saved as (
    select exists (select 1 from weekly_placeholder_schedules w where w.week_start = p_week) as yes
  ),
  cells as (
    select r.staff_id, r.staff_name, r.group_key, r.slot_index, d.day,
           case r.group_key when 'boh' then 'BOH' when 'kitchen' then 'Kitchen' else 'Management' end as role,
           coalesce(case when saved.yes then w.shift_type else t.shift_type end, 'OFF') as planned
      from slot_roster() r
      join staff s on s.id = r.staff_id and s.active
     cross join saved
     -- weekday is 0 = Sunday in every schedule table; a week starts on Monday
     cross join (select p_week + i as day, extract(dow from p_week + i)::int as wd from generate_series(0, 6) i) d
      left join weekly_placeholder_schedules w
        on w.week_start = p_week and w.group_key = r.group_key and w.slot_index = r.slot_index and w.weekday = d.wd
      left join placeholder_schedule t
        on t.group_key = r.group_key and t.slot_index = r.slot_index and t.weekday = d.wd
  ),
  dated as (
    select c.*, coalesce(nullif(o.override_type, ''), c.planned) as code,
           (o.override_type = 'OFF' and o.rail_request_id is not null) as rail_off
      from cells c
      left join schedule_overrides o on o.staff_id = c.staff_id and o.date = c.day
  ),
  named as (
    select d.*, op.label, op.start_time, op.end_time, coalesce(op.role = d.role, false) as own_option,
           -- the app shows this shift as a plain "Yes" for these two, with no time
           (d.group_key = 'kitchen' and d.code = 'KITCHEN' and d.staff_name ~ '^(Jenny|Ajuma)') as yes_only,
           not (d.code in ('', 'OFF', 'RO', 'GAP')
                or exists (select 1 from role_shift_options x where x.code = d.code and x.is_off)) as working,
           (coalesce(d.rail_off, false) or d.code = 'RO' or d.code ~* '_(RO|REQOFF|REQUESTOFF)\d*$'
            or coalesce(op.is_off and op.label ~* '^\s*(r\s*[./]?\s*o\.?|req(uest)?\.?\s*off)\s*$', false)) as is_ro
      from dated d
      left join lateral (
        select x.role, x.label, x.is_off, x.start_time, x.end_time
          from role_shift_options x where x.code = d.code
         order by (x.role = d.role) desc, x.sort_order, x.role limit 1
      ) op on true
  )
  -- Someone on two grids is one person: their working row for the day wins.
  select distinct on (n.staff_id, n.day)
         n.staff_id, n.staff_name, n.group_key, n.slot_index, n.day, n.code,
         case when n.working then case when n.yes_only then 'Yes' else coalesce(n.label, n.code) end end, n.working,
         case when n.working then null when n.is_ro then 'RO' else 'OFF' end,
         case when n.working and not n.yes_only then n.start_time end, case when n.working and not n.yes_only then n.end_time end
    from named n
   order by n.staff_id, n.day, n.working desc, n.own_option desc, n.group_key, n.slot_index;
$$;

/* --------------------------------------------------------- who's asking ---- */

create or replace function public.clock_require_tablet()
returns void
language plpgsql
stable
set search_path = public, pg_temp
as $$
begin
  if not public.is_tablet() then
    raise exception 'Only the clock tablet can do this.' using errcode = 'insufficient_privilege';
  end if;
end
$$;

create or replace function public.clock_require_manager()
returns void
language plpgsql
stable
set search_path = public, pg_temp
as $$
begin
  if auth.uid() is null or auth.role() is distinct from 'authenticated' or public.is_tablet() then
    raise exception 'Only a signed-in manager can do this.' using errcode = 'insufficient_privilege';
  end if;
end
$$;

/* ------------------------------------------------- automatic clock-out ---- */

create or replace function public.clock_close_overdue()
returns integer
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  p record;
  cut timestamptz;
  n integer := 0;
begin
  for p in
    select id, clock_in from time_punches
     where clock_out is null and deleted_at is null and clock_cutoff(clock_in) <= clock_now()
     for update skip locked
  loop
    cut := clock_cutoff(p.clock_in);
    update time_punches
       set clock_out = cut, out_source = 'auto_clockout', needs_review = true,
           review_reasons = array_append(review_reasons, 'auto_clockout')
     where id = p.id;
    insert into punch_edits (punch_id, action, old_value, new_value, reason)
    values (p.id, 'auto_clockout', jsonb_build_object('clock_out', null),
            jsonb_build_object('clock_out', cut), 'Not clocked out — closed automatically');
    n := n + 1;
  end loop;
  return n;
end
$$;
comment on function public.clock_close_overdue() is
  'Closes every punch still open past the auto clock-out time, at exactly that time, flagged for review. Harmless to call any time.';

/* ----------------------------------------------------------------- PINs ---- */

-- null = right PIN. Otherwise the refusal to hand back. It RETURNS the refusal rather than
-- raising it: an error would roll the wrong-try count back with it.
create or replace function public.clock_check_pin(p_staff uuid, p_pin text)
returns jsonb
language plpgsql
set search_path = public, extensions, pg_temp
as $$
declare
  r staff_pins%rowtype;
  cfg clock_settings%rowtype;
  tries integer;
  until_at timestamptz;
begin
  select * into cfg from clock_settings;
  select * into r from staff_pins where staff_id = p_staff for update;
  if not found or r.pin_hash is null then
    return jsonb_build_object('ok', false, 'error', 'no_pin');
  end if;
  if r.locked_until > clock_now() then
    return jsonb_build_object('ok', false, 'error', 'locked', 'until', r.locked_until);
  end if;
  if coalesce(p_pin, '') ~ '^[0-9]{4}$' and crypt(p_pin, r.pin_hash) = r.pin_hash then
    if r.failed_tries <> 0 or r.locked_until is not null then
      update staff_pins set failed_tries = 0, locked_until = null, updated_at = clock_now() where staff_id = p_staff;
    end if;
    return null;
  end if;
  tries := r.failed_tries + 1;
  if tries >= cfg.wrong_pin_tries then
    until_at := clock_now() + make_interval(mins => cfg.wrong_pin_lock_minutes);
    update staff_pins set failed_tries = 0, locked_until = until_at, updated_at = clock_now() where staff_id = p_staff;
    return jsonb_build_object('ok', false, 'error', 'locked', 'until', until_at);
  end if;
  update staff_pins set failed_tries = tries, locked_until = null, updated_at = clock_now() where staff_id = p_staff;
  return jsonb_build_object('ok', false, 'error', 'wrong_pin', 'tries_left', cfg.wrong_pin_tries - tries);
end
$$;

/* ---------------------------------------------------------- the punch ---- */

-- What the confirmation shows, for the person who just entered their own PIN.
create or replace function public.clock_receipt(p_punch uuid, p_action text)
returns jsonb
language sql
stable
set search_path = public, pg_temp
as $$
  with p as (
    select t.*, s.name, clock_monday(clock_local_date(t.clock_in)) as wk
      from time_punches t join staff s on s.id = t.staff_id where t.id = p_punch
  ),
  wk as (
    select floor(sum(extract(epoch from coalesce(t.clock_out, greatest(clock_now(), t.clock_in)) - t.clock_in)) / 60)::int as minutes,
           count(distinct clock_local_date(t.clock_in))::int as days_worked
      from time_punches t, p
     where t.staff_id = p.staff_id and t.deleted_at is null and clock_monday(clock_local_date(t.clock_in)) = p.wk
  ),
  days as (select g.* from p, lateral clock_grid_days(p.wk) g where g.staff_id = p.staff_id and g.working)
  select jsonb_build_object(
           'ok', true, 'action', p_action, 'name', p.name,
           'at', case p_action when 'in' then p.clock_in else p.clock_out end,
           'clock_in', p.clock_in,
           'reasons', to_jsonb(p.review_reasons),
           'week', jsonb_build_object('minutes', wk.minutes, 'shifts', wk.days_worked, 'planned', (select count(*) from days)),
           'shift', (select jsonb_build_object('group', d.group_key, 'label', d.label,
                                               'start', to_char(d.start_time, 'HH24:MI'), 'end', to_char(d.end_time, 'HH24:MI'))
                       from days d where d.day = clock_local_date(p.clock_in)))
    from p, wk;
$$;

-- The punch itself, once the PIN is right. Used by clock_punch and clock_set_pin.
create or replace function public.clock_do_punch(p_staff uuid, p_action text, p_client_id uuid, p_device text)
returns jsonb
language plpgsql
set search_path = public, extensions, pg_temp
as $$
declare
  at_time timestamptz := date_trunc('second', clock_now());
  today date := clock_local_date(clock_now());
  cfg clock_settings%rowtype;
  who record;
  cur time_punches%rowtype;
  sh record;
  start_at timestamptz;
  opens_at timestamptz;
  why text[] := '{}';
  made uuid;
begin
  select * into cfg from clock_settings;

  -- The same tap sent twice (the reply was lost): answer it again, record nothing.
  select * into cur from time_punches
   where (p_action = 'in' and client_id = p_client_id) or (p_action = 'out' and out_client_id = p_client_id);
  if found then
    if cur.staff_id <> p_staff then
      return jsonb_build_object('ok', false, 'error', 'bad_request');
    end if;
    return clock_receipt(cur.id, p_action);
  end if;

  select * into cur from time_punches where staff_id = p_staff and clock_out is null and deleted_at is null for update;

  if p_action = 'out' then
    if not found then
      select * into cur from time_punches
       where staff_id = p_staff and deleted_at is null and out_source = 'auto_clockout' and clock_out > clock_now() - interval '12 hours'
       order by clock_out desc limit 1;
      if found then
        return jsonb_build_object('ok', false, 'error', 'auto_closed', 'at', cur.clock_out);
      end if;
      return jsonb_build_object('ok', false, 'error', 'not_in');
    end if;
    update time_punches set clock_out = greatest(at_time, clock_in), out_source = 'tablet', out_client_id = p_client_id where id = cur.id;
    return clock_receipt(cur.id, 'out');
  end if;

  if found then
    return jsonb_build_object('ok', false, 'error', 'already_in', 'since', cur.clock_in);
  end if;
  select * into who from clock_people() c where c.staff_id = p_staff;
  if not found or not who.on_clock then
    return jsonb_build_object('ok', false, 'error', 'not_on_clock');
  end if;

  select * into sh from clock_grid_days(clock_monday(today)) g where g.staff_id = p_staff and g.day = today and g.working;
  if not found then
    why := array_append(why, 'not_scheduled');
  elsif sh.start_time is not null then
    start_at := (today + sh.start_time) at time zone cfg.time_zone;
    opens_at := start_at - make_interval(mins => cfg.early_window_minutes);
    if clock_now() < opens_at and not who.no_early_limit then
      return jsonb_build_object('ok', false, 'error', 'too_early', 'from', opens_at, 'start', start_at);
    end if;
  end if;

  if exists (select 1 from time_punches t where t.staff_id = p_staff and t.deleted_at is null and clock_local_date(t.clock_in) = today) then
    why := array_append(why, 'second_punch');
  end if;
  if not exists (select 1 from time_punches t join staff_pins k on k.staff_id = t.staff_id
                  where t.staff_id = p_staff and t.source = 'tablet' and t.created_at >= k.pin_set_at) then
    why := array_append(why, 'first_pin');
  end if;

  begin
    insert into time_punches (client_id, staff_id, clock_in, source, needs_review, review_reasons, device_id, scheduled_code, scheduled_start, created_at)
    values (p_client_id, p_staff, at_time, 'tablet', cardinality(why) > 0, why, left(p_device, 80), sh.code, start_at, clock_now())
    returning id into made;
  exception when unique_violation then -- two taps at the same instant
    select * into cur from time_punches where staff_id = p_staff and clock_out is null and deleted_at is null;
    return jsonb_build_object('ok', false, 'error', 'already_in', 'since', cur.clock_in);
  end;
  return clock_receipt(made, 'in');
end
$$;

create or replace function public.clock_punch(p_staff uuid, p_pin text, p_action text, p_client_id uuid, p_device text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  refused jsonb;
begin
  perform clock_require_tablet();
  if p_staff is null or p_client_id is null or p_action is null or p_action not in ('in', 'out') then
    return jsonb_build_object('ok', false, 'error', 'bad_request');
  end if;
  perform clock_close_overdue();
  refused := clock_check_pin(p_staff, p_pin);
  if refused is not null then
    return refused;
  end if;
  return clock_do_punch(p_staff, p_action, p_client_id, p_device);
end
$$;

create or replace function public.clock_set_pin(p_staff uuid, p_pin text, p_client_id uuid, p_device text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  res jsonb;
begin
  perform clock_require_tablet();
  if p_staff is null or p_client_id is null or coalesce(p_pin, '') !~ '^[0-9]{4}$' then
    return jsonb_build_object('ok', false, 'error', 'bad_request');
  end if;
  if not exists (select 1 from clock_people() c where c.staff_id = p_staff and c.on_clock) then
    return jsonb_build_object('ok', false, 'error', 'not_on_clock');
  end if;
  perform clock_close_overdue();
  insert into staff_pins (staff_id) values (p_staff) on conflict (staff_id) do nothing;
  update staff_pins
     set pin_hash = crypt(p_pin, gen_salt('bf', 8)), pin_set_at = clock_now(), failed_tries = 0, locked_until = null, updated_at = clock_now()
   where staff_id = p_staff and pin_hash is null;
  if not found then
    -- They have a PIN. The same "create PIN" sent twice still gets its answer, but only
    -- with the right PIN; anything else is refused and counts as a wrong try.
    res := clock_check_pin(p_staff, p_pin);
    if res is not null then
      return case when res ->> 'error' = 'wrong_pin' then jsonb_build_object('ok', false, 'error', 'pin_exists') else res end;
    end if;
  end if;
  res := case when exists (select 1 from time_punches t where t.staff_id = p_staff and t.clock_out is null and t.deleted_at is null and t.client_id <> p_client_id)
              -- in already (a manager reset the PIN mid-shift): the new PIN is saved, nothing else
              then jsonb_build_object('ok', false, 'error', 'already_in')
              else clock_do_punch(p_staff, 'in', p_client_id, p_device) end;
  return res || jsonb_build_object('pin_saved', true);
end
$$;

/* ---------------------------------------------------- what the tablet sees ---- */

create or replace function public.clock_week_published(p_week date, p_section text)
returns boolean
language sql
stable
set search_path = public, pg_temp
as $$ -- the section's own mark, or an old week-level publish (as the app reads it)
  select exists (select 1 from schedule_weeks w where w.week_start = p_week and w.published and w.section in (p_section, 'ALL'));
$$;

create or replace function public.clock_board()
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  today date := clock_local_date(clock_now());
  wk date := clock_monday(today);
  cfg clock_settings%rowtype;
begin
  perform clock_require_tablet();
  perform clock_close_overdue();
  select * into cfg from clock_settings;
  return jsonb_build_object(
    'now', clock_now(),
    'today', today,
    'week_start', wk,
    'time_zone', cfg.time_zone,
    'early_minutes', cfg.early_window_minutes,
    'close', cfg.close_times ->> lower(to_char(today, 'dy')),
    'people', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', c.staff_id, 'name', c.staff_name, 'on_clock', c.on_clock,
               'pin_set', coalesce(k.pin_set, false),
               'locked_until', case when k.locked_until > clock_now() then k.locked_until end,
               'in_since', op.clock_in,
               'done', op.id is null and exists (select 1 from time_punches t where t.staff_id = c.staff_id and t.deleted_at is null and clock_local_date(t.clock_in) = today),
               'auto_out_at', case when op.id is null then (
                  select t.clock_out from time_punches t
                   where t.staff_id = c.staff_id and t.deleted_at is null and t.out_source = 'auto_clockout' and t.clock_out > clock_now() - interval '12 hours'
                   order by t.clock_out desc limit 1) end
             ) order by c.staff_name)
        from clock_people() c
        left join staff_pins k on k.staff_id = c.staff_id
        left join time_punches op on op.staff_id = c.staff_id and op.clock_out is null and op.deleted_at is null
       where c.on_clock or op.id is not null), '[]'::jsonb),
    'lineup', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', g.staff_id, 'name', g.staff_name, 'group', g.group_key, 'on_clock', c.on_clock, 'label', g.label,
               'no_early_limit', c.no_early_limit,
               'start', to_char(g.start_time, 'HH24:MI'), 'end', to_char(g.end_time, 'HH24:MI')
             ) order by g.start_time nulls last, g.group_key, g.slot_index)
        from clock_grid_days(wk) g
        join clock_people() c on c.staff_id = g.staff_id
       where g.day = today and g.working and (g.group_key <> 'management' or c.on_clock)), '[]'::jsonb)
  );
end
$$;

create or replace function public.clock_schedule(p_section text, p_week date)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  today date := clock_local_date(clock_now());
  this_week date := clock_monday(today);
  saved boolean;
  published boolean;
  rows_out jsonb;
begin
  perform clock_require_tablet();
  if p_section is null or p_section not in ('boh', 'foh') or p_week is null or p_week <> clock_monday(p_week)
     or abs(p_week - this_week) > 28 then
    return jsonb_build_object('ok', false, 'error', 'bad_request');
  end if;

  if p_section = 'boh' then
    saved := exists (select 1 from weekly_placeholder_schedules w where w.week_start = p_week);
    published := clock_week_published(p_week, 'BOHKITCHEN');
    -- A week never saved: this week shows the usual week, as Set Schedule does (and as the
    -- punch rules read it); any other week isn't set yet.
    if saved or p_week = this_week then
      select jsonb_agg(x.r order by x.grp, x.slot) into rows_out from (
        select case min(g.group_key) when 'boh' then 0 when 'kitchen' then 1 else 2 end as grp, min(g.slot_index) as slot,
               jsonb_build_object('name', g.staff_name, 'groups', to_jsonb(array_agg(distinct g.group_key)),
                 'days', jsonb_agg(jsonb_build_object('day', g.day, 'group', g.group_key, 'label', g.label, 'off', g.off_kind,
                           'start', to_char(g.start_time, 'HH24:MI'), 'end', to_char(g.end_time, 'HH24:MI')) order by g.day)) as r
          from clock_grid_days(p_week) g
          join clock_people() c on c.staff_id = g.staff_id
         where g.group_key <> 'management' or c.on_clock
         group by g.staff_id, g.staff_name) x;
    end if;
    return jsonb_build_object('ok', true, 'section', 'boh', 'week_start', p_week, 'today', today,
      'state', case when published and saved then 'published' when saved then 'saved' when p_week = this_week then 'usual' else 'not_set' end,
      'rows', coalesce(rows_out, '[]'::jsonb));
  end if;

  -- FOH: published weeks only, view only.
  if not clock_week_published(p_week, 'FOH') then
    return jsonb_build_object('ok', true, 'section', 'foh', 'week_start', p_week, 'today', today, 'state', 'not_published', 'rows', '[]'::jsonb);
  end if;
  saved := exists (select 1 from weekly_schedules w where w.week_start = p_week);
  select jsonb_agg(jsonb_build_object('name', x.name, 'role', x.role, 'days', x.days) order by x.ord, x.role, x.created_at, x.name) into rows_out
    from (
      select s.name, s.created_at, pr.role,
             coalesce(array_position(array['Bar', 'Servers', 'Busser/Runner', 'Expo', 'Host', 'Training'], pr.role), 99) as ord,
             jsonb_agg(jsonb_build_object('day', d.day,
               'label', case when not f.off then coalesce(op.label, v.code) end,
               'off', case when not f.off then null
                           when (o.override_type = 'OFF' and o.rail_request_id is not null) or v.code = 'RO' or v.code ~* '_(RO|REQOFF|REQUESTOFF)\d*$'
                             or coalesce(op.is_off and op.label ~* '^\s*(r\s*[./]?\s*o\.?|req(uest)?\.?\s*off)\s*$', false) then 'RO'
                           else 'OFF' end) order by d.day) as days
        from staff s
        join lateral (select coalesce((select r.role from staff_roles r where r.staff_id = s.id order by r.is_primary desc, r.sort_order limit 1), s.role) as role) pr on true
       cross join (select p_week + i as day, extract(dow from p_week + i)::int as wd from generate_series(0, 6) i) d
        left join weekly_schedules w on w.week_start = p_week and w.staff_id = s.id and w.weekday = d.wd
        left join schedule_patterns t on t.staff_id = s.id and t.weekday = d.wd
        left join schedule_overrides o on o.staff_id = s.id and o.date = d.day
       cross join lateral (select coalesce(nullif(o.override_type, ''), case when saved then w.shift_type else t.shift_type end, 'OFF') as code) v
        left join lateral (select x.label, x.is_off from role_shift_options x where x.code = v.code
                            order by (x.role = pr.role) desc, x.sort_order, x.role limit 1) op on true
       cross join lateral (select v.code in ('', 'OFF', 'RO', 'GAP') or exists (select 1 from role_shift_options x where x.code = v.code and x.is_off) as off) f
       where s.active and coalesce(s.section, 'FOH') = 'FOH'
       group by s.id, s.name, s.created_at, pr.role
    ) x;
  return jsonb_build_object('ok', true, 'section', 'foh', 'week_start', p_week, 'today', today, 'state', 'published', 'rows', coalesce(rows_out, '[]'::jsonb));
end
$$;

/* ------------------------------------------------------------ managers ---- */

create or replace function public.punch_as_json(p time_punches)
returns jsonb
language sql
immutable
as $$
  select jsonb_build_object('staff_id', p.staff_id, 'clock_in', p.clock_in, 'clock_out', p.clock_out, 'source', p.source,
                            'out_source', p.out_source, 'needs_review', p.needs_review, 'review_reasons', to_jsonb(p.review_reasons),
                            'deleted_at', p.deleted_at);
$$;

create or replace function public.punch_reason(p_reason text)
returns text
language plpgsql
immutable
as $$
begin
  if length(btrim(coalesce(p_reason, ''))) = 0 then
    raise exception 'Type a short reason first.' using errcode = 'check_violation';
  end if;
  return left(btrim(p_reason), 500);
end
$$;

-- Add (p_punch null) or edit a punch. An edited punch counts as reviewed.
create or replace function public.punch_save(p_punch uuid, p_staff uuid, p_in timestamptz, p_out timestamptz, p_reason text)
returns uuid
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  why text;
  old_row time_punches%rowtype;
  new_row time_punches%rowtype;
  who uuid := p_staff;
begin
  perform clock_require_manager();
  why := punch_reason(p_reason);
  if p_in is null then
    raise exception 'Enter the clock-in time.' using errcode = 'check_violation';
  end if;
  if p_punch is not null then
    select * into old_row from time_punches where id = p_punch for update;
    if not found then
      raise exception 'That punch no longer exists.' using errcode = 'no_data_found';
    end if;
    if old_row.deleted_at is not null then
      raise exception 'That punch was deleted. Restore it first.' using errcode = 'check_violation';
    end if;
    if p_staff is not null and p_staff <> old_row.staff_id then
      raise exception 'A punch can''t be moved to someone else. Delete it and add one for them.' using errcode = 'check_violation';
    end if;
    who := old_row.staff_id;
  end if;
  if who is null or not exists (select 1 from staff where id = who) then
    raise exception 'Pick the person.' using errcode = 'check_violation';
  end if;
  if p_out is not null and p_out <= p_in then
    raise exception 'The clock-out has to be after the clock-in.' using errcode = 'check_violation';
  end if;
  if p_out is not null and p_out - p_in > interval '24 hours' then
    raise exception 'That shift is longer than 24 hours. Check the dates.' using errcode = 'check_violation';
  end if;
  if greatest(p_in, p_out) > clock_now() + interval '1 minute' then
    raise exception 'That time hasn''t happened yet.' using errcode = 'check_violation';
  end if;
  if p_out is null and clock_cutoff(p_in) <= clock_now() then
    raise exception 'Enter the clock-out time too: that shift is over.' using errcode = 'check_violation';
  end if;
  if exists (select 1 from time_punches t
              where t.staff_id = who and t.deleted_at is null and t.id is distinct from p_punch
                and t.clock_in < coalesce(p_out, 'infinity') and coalesce(t.clock_out, 'infinity') > p_in) then
    raise exception 'That overlaps another punch for the same person.' using errcode = 'check_violation';
  end if;

  if p_punch is null then
    insert into time_punches (client_id, staff_id, clock_in, clock_out, source, out_source, reviewed_at, reviewed_by)
    values (gen_random_uuid(), who, p_in, p_out, 'manager_edit', case when p_out is not null then 'manager_edit' end, clock_now(), auth.uid())
    returning * into new_row;
  else
    perform set_config('hmng.punch_audit', 'on', true);
    update time_punches
       set clock_in = p_in, clock_out = p_out,
           out_source = case when p_out is null then null when p_out is distinct from old_row.clock_out then 'manager_edit' else out_source end,
           out_client_id = case when p_out is null then null else out_client_id end,
           needs_review = false, reviewed_at = clock_now(), reviewed_by = auth.uid()
     where id = p_punch
     returning * into new_row;
    perform set_config('hmng.punch_audit', '', true);
  end if;
  insert into punch_edits (punch_id, action, manager_id, manager_email, old_value, new_value, reason)
  values (new_row.id, case when p_punch is null then 'add' else 'edit' end, auth.uid(), auth.jwt() ->> 'email',
          case when p_punch is not null then punch_as_json(old_row) end, punch_as_json(new_row), why);
  return new_row.id;
end
$$;

-- Delete = marked deleted, never gone. p_restore brings it back.
create or replace function public.punch_delete(p_punch uuid, p_reason text, p_restore boolean default false)
returns void
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  why text;
  old_row time_punches%rowtype;
  new_row time_punches%rowtype;
begin
  perform clock_require_manager();
  why := punch_reason(p_reason);
  select * into old_row from time_punches where id = p_punch for update;
  if not found then
    raise exception 'That punch no longer exists.' using errcode = 'no_data_found';
  end if;
  if (old_row.deleted_at is not null) = (not p_restore) then
    return; -- already so
  end if;
  if p_restore and exists (select 1 from time_punches t
              where t.staff_id = old_row.staff_id and t.deleted_at is null and t.id <> p_punch
                and t.clock_in < coalesce(old_row.clock_out, 'infinity') and coalesce(t.clock_out, 'infinity') > old_row.clock_in) then
    raise exception 'It can''t come back: it overlaps another punch for the same person.' using errcode = 'check_violation';
  end if;
  perform set_config('hmng.punch_audit', 'on', true);
  update time_punches
     set deleted_at = case when p_restore then null else clock_now() end, deleted_by = case when p_restore then null else auth.uid() end
   where id = p_punch returning * into new_row;
  perform set_config('hmng.punch_audit', '', true);
  insert into punch_edits (punch_id, action, manager_id, manager_email, old_value, new_value, reason)
  values (p_punch, case when p_restore then 'restore' else 'delete' end, auth.uid(), auth.jwt() ->> 'email', punch_as_json(old_row), punch_as_json(new_row), why);
end
$$;

-- "Looks right": clears the review flag, times unchanged.
create or replace function public.punch_resolve(p_punch uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  why text;
  old_row time_punches%rowtype;
  new_row time_punches%rowtype;
begin
  perform clock_require_manager();
  why := punch_reason(p_reason);
  select * into old_row from time_punches where id = p_punch and deleted_at is null for update;
  if not found then
    raise exception 'That punch no longer exists.' using errcode = 'no_data_found';
  end if;
  if not old_row.needs_review then
    return;
  end if;
  perform set_config('hmng.punch_audit', 'on', true);
  update time_punches set needs_review = false, reviewed_at = clock_now(), reviewed_by = auth.uid() where id = p_punch returning * into new_row;
  perform set_config('hmng.punch_audit', '', true);
  insert into punch_edits (punch_id, action, manager_id, manager_email, old_value, new_value, reason)
  values (p_punch, 'resolve', auth.uid(), auth.jwt() ->> 'email', punch_as_json(old_row), punch_as_json(new_row), why);
end
$$;

create or replace function public.clock_reset_pin(p_staff uuid)
returns void
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
begin
  perform clock_require_manager();
  update staff_pins
     set pin_hash = null, pin_set_at = null, failed_tries = 0, locked_until = null, reset_at = clock_now(), reset_by = auth.uid(), updated_at = clock_now()
   where staff_id = p_staff;
end
$$;

/* ---------------------------------------------------------- who may call ---- */

-- Supabase lets every signed-in AND signed-out client call any function in public unless
-- told otherwise. Close all of these, then open only the ones meant to be called.
do $$
declare
  f record;
begin
  for f in
    select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.proname in ('clock_now', 'clock_local_date', 'clock_monday', 'clock_cutoff', 'clock_people', 'clock_grid_days',
                         'clock_require_tablet', 'clock_require_manager', 'clock_close_overdue', 'clock_check_pin', 'clock_receipt',
                         'clock_do_punch', 'clock_punch', 'clock_set_pin', 'clock_week_published', 'clock_board', 'clock_schedule',
                         'punch_as_json', 'punch_reason', 'punch_save', 'punch_delete', 'punch_resolve', 'clock_reset_pin')
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
  end loop;
end $$;

grant execute on function public.clock_board() to authenticated;
grant execute on function public.clock_schedule(text, date) to authenticated;
grant execute on function public.clock_punch(uuid, text, text, uuid, text) to authenticated;
grant execute on function public.clock_set_pin(uuid, text, uuid, text) to authenticated;
grant execute on function public.clock_close_overdue() to authenticated;
grant execute on function public.punch_save(uuid, uuid, timestamptz, timestamptz, text) to authenticated;
grant execute on function public.punch_delete(uuid, text, boolean) to authenticated;
grant execute on function public.punch_resolve(uuid, text) to authenticated;
grant execute on function public.clock_reset_pin(uuid) to authenticated;

-- Checks (read-only; 2 and 3 roll back).
--   1) what signed-in accounts may call. Expect exactly these 9, and none callable signed out:
--      clock_board, clock_close_overdue, clock_punch, clock_reset_pin, clock_schedule,
--      clock_set_pin, punch_delete, punch_resolve, punch_save
--      (0034's check 4 now lists these 9 as well as rls_auto_enable. Each one checks who is
--      calling before it does anything.)
--        select p.proname, has_function_privilege('anon', p.oid, 'execute') as signed_out
--          from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--         where n.nspname = 'public' and (p.proname like 'clock\_%' or p.proname like 'punch\_%')
--           and p.prorettype <> 'trigger'::regtype and has_function_privilege('authenticated', p.oid, 'execute')
--         order by 1;
--   2) AS THE TABLET, without any tablet account existing: today's people and line-up.
--      Compare with BOH & Kitchen in Set Schedule for today:
--        begin;
--        select set_config('request.jwt.claims', '{"role":"authenticated","app_metadata":{"role":"tablet"}}', true);
--        set local role authenticated;
--        select x.part, x.item ->> 'name' as name, x.item ->> 'group' as grid, x.item ->> 'label' as shift, x.item ->> 'start' as starts,
--               x.item ->> 'pin_set' as pin_set
--          from (select public.clock_board() as b) t,
--               lateral (select 'can clock in' as part, jsonb_array_elements(t.b -> 'people') as item
--                        union all select 'on today', jsonb_array_elements(t.b -> 'lineup')) x
--         order by 1, 2;
--        rollback;
--   3) AS A MANAGER the tablet's functions refuse (expect "Only the clock tablet can do this."):
--        begin;
--        select set_config('request.jwt.claims', '{"role":"authenticated","sub":"11111111-1111-1111-1111-111111111111","app_metadata":{"provider":"email"}}', true);
--        set local role authenticated;
--        select public.clock_board();
--        rollback;

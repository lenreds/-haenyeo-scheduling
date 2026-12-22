-- Migration 0032: BOH / Kitchen / Management schedule cells carry the staff ID.
-- Run in the Supabase SQL editor. Emails nobody; changes no shift, no name, no lock.
-- Idempotent — safe to run more than once.
--
-- Today a cell in those grids is (group, slot number, weekday) plus a text copy of the
-- name (slot_name, on the weekly rows). Who sits in slot 0, 1, 2 … comes from
-- staff_roles: the people holding that grid's role (BOH / Kitchen / Management) in
-- sort_order — the app builds its rosters exactly that way, and writes the name it shows
-- in that row into slot_name ("" for rows past the end of the roster). Every clock punch
-- must point at a real staff record, so each cell now stores the staff ID as well.
--
-- What it does:
--   1. An optional staff_id column on placeholder_schedule (the template) and
--      weekly_placeholder_schedules (the weeks). Deleting a staff member clears it.
--   2. Backfill: a week cell gets the person the app shows in that slot today ONLY when
--      the name stored on the cell agrees. A cell written for someone else — a slot that
--      changed hands, a person since deleted — is left without a person rather than given
--      the wrong one; check 2 lists them. A cell with NO stored name was past the end of
--      the roster when written: from this week on it goes to whoever now has that row (the
--      screen shows them those shifts); in past weeks nobody was there, so it stays empty.
--      slot_name is NOT touched.
--      Template cells have no stored name and get the person the app shows.
--   3. A trigger fills staff_id on any new cell written without one, by the same rule.
--      Every copy of the app open today writes cells without it, so no schedule code
--      changes: the grids still read and write by slot exactly as before. A cell whose
--      person was deleted stays empty (it is never handed to the next person in line).
--   4. The 0027 lock guard also refuses moving a locked week's cell to a DIFFERENT person.
--      Filling an empty staff_id, or clearing it (staff deleted), stays allowed.
--
-- Run supabase/fixes/2026-12-22_grid_positions.sql FIRST: the Staff tab saves a person's
-- position as their current row number, so after a deletion two people can share a
-- sort_order (live on 21 Dec: Freddy and Temo, both 2) and a new person can land in the
-- middle. That file gives every row its own number. As a backstop, ties are broken by name
-- (code-point order), here and in the app (src/lib/rosterOrder.js), so both always agree.

-- 1) columns -----------------------------------------------------------------------
alter table public.placeholder_schedule
  add column if not exists staff_id uuid references public.staff(id) on delete set null;
alter table public.weekly_placeholder_schedules
  add column if not exists staff_id uuid references public.staff(id) on delete set null;

create index if not exists idx_placeholder_schedule_staff on public.placeholder_schedule(staff_id);
create index if not exists idx_weekly_placeholder_staff on public.weekly_placeholder_schedules(staff_id, week_start);

comment on column public.placeholder_schedule.staff_id is
  'Who this template slot is (0032). Filled from staff_roles order; slot_index stays what the grids read.';
comment on column public.weekly_placeholder_schedules.staff_id is
  'Who this cell is (0032). Filled when written, only if slot_name agrees with the roster; slot_name kept as the old text copy.';

-- 2) the roster rule, in one place -------------------------------------------------------
create or replace function public.slot_roster()
returns table (group_key text, slot_index integer, staff_id uuid, staff_name text)
language sql
stable
as $$
  select case r.role when 'BOH' then 'boh' when 'Kitchen' then 'kitchen' else 'management' end,
         (row_number() over (partition by r.role order by r.sort_order, s.name collate "C", s.id) - 1)::integer,
         r.staff_id,
         s.name
    from public.staff_roles r
    join public.staff s on s.id = r.staff_id
   where r.role in ('BOH', 'Kitchen', 'Management');
$$;

comment on function public.slot_roster() is
  'Read-only: who sits in each BOH / Kitchen / Management slot, as the app builds its rosters (staff_roles by sort_order, ties by name).';

-- 3) backfill (the lock guard allows it: no shift, week, group, slot or weekday changes) --
-- First run only: once any cell has a person, a re-run leaves every cell alone, so a
-- cell emptied later by a staff delete is never handed to the next person in line.
do $$
begin
  if not exists (select 1 from public.placeholder_schedule where staff_id is not null) then
    update public.placeholder_schedule p
       set staff_id = r.staff_id
      from public.slot_roster() r
     where p.staff_id is null
       and r.group_key = p.group_key
       and r.slot_index = p.slot_index;
  end if;

  if not exists (select 1 from public.weekly_placeholder_schedules where staff_id is not null) then
    update public.weekly_placeholder_schedules w
       set staff_id = r.staff_id
      from public.slot_roster() r
     where w.staff_id is null
       and r.group_key = w.group_key
       and r.slot_index = w.slot_index
       and (w.slot_name = r.staff_name
            or (coalesce(w.slot_name, '') = ''
                and w.week_start >= date_trunc('week', now() at time zone 'America/New_York')::date));
  end if;
end $$;

-- 4) fill on write -----------------------------------------------------------------------
-- Fills only a cell that never had a person: a new row, or an old row still empty. A
-- cell CLEARED by a staff delete (on delete set null) stays empty — re-filling it would
-- hand that person's past shifts to whoever now sits in the slot (and, on a locked week,
-- make the staff delete fail). A week cell whose stored name is someone else stays empty
-- too. (The template table has no slot_name; to_jsonb reads it as missing.)
create or replace function public.placeholder_fill_staff_id()
returns trigger
language plpgsql
as $$
declare
  stored_name text := coalesce(to_jsonb(new) ->> 'slot_name', '');
begin
  if new.staff_id is null and (tg_op = 'INSERT' or old.staff_id is null) then
    select r.staff_id into new.staff_id
      from public.slot_roster() r
     where r.group_key = new.group_key and r.slot_index = new.slot_index
       and (stored_name = '' or stored_name = r.staff_name);
  end if;
  return new;
end
$$;

-- Trigger names sort before *_lock_guard, so the guard sees the filled value.
drop trigger if exists placeholder_schedule_fill_staff on public.placeholder_schedule;
create trigger placeholder_schedule_fill_staff
  before insert or update on public.placeholder_schedule
  for each row execute function public.placeholder_fill_staff_id();

drop trigger if exists weekly_placeholder_schedules_fill_staff on public.weekly_placeholder_schedules;
create trigger weekly_placeholder_schedules_fill_staff
  before insert or update on public.weekly_placeholder_schedules
  for each row execute function public.placeholder_fill_staff_id();

-- 5) the 0027 guard, plus: a locked week's cell can't move to a different person --------
-- Identical to 0027 except the marked UPDATE line.
create or replace function public.weekly_placeholder_schedules_lock_guard()
returns trigger
language plpgsql
as $$
declare
  sec_old text;
  sec_new text;
  label text;
  tmpl text;
begin
  if tg_op <> 'INSERT' then
    sec_old := case old.group_key when 'management' then 'MANAGEMENT' else 'BOHKITCHEN' end;
  end if;
  if tg_op <> 'DELETE' then
    sec_new := case new.group_key when 'management' then 'MANAGEMENT' else 'BOHKITCHEN' end;
  end if;
  label := case coalesce(sec_new, sec_old) when 'MANAGEMENT' then 'Management' else 'BOH+Kitchen' end;

  if tg_op = 'INSERT' then
    if public.schedule_section_locked(new.week_start, sec_new) then
      select shift_type into tmpl from public.placeholder_schedule
       where group_key = new.group_key and slot_index = new.slot_index and weekday = new.weekday;
      if new.shift_type is distinct from coalesce(tmpl, 'OFF') then
        raise exception '% is locked for the week of % — unlock it in Set Schedule to change it.', label, new.week_start
          using errcode = 'check_violation';
      end if;
    end if;
    return new;
  elsif tg_op = 'UPDATE' then
    if (new.shift_type is distinct from old.shift_type or new.week_start is distinct from old.week_start
        or new.group_key is distinct from old.group_key or new.slot_index is distinct from old.slot_index
        or new.weekday is distinct from old.weekday
        -- 0032: reassigning the cell to another person (filling an empty one or clearing it is fine)
        or (old.staff_id is not null and new.staff_id is not null and new.staff_id <> old.staff_id))
       and (public.schedule_section_locked(old.week_start, sec_old) or public.schedule_section_locked(new.week_start, sec_new)) then
      raise exception '% is locked for the week of % — unlock it in Set Schedule to change it.', label, old.week_start
        using errcode = 'check_violation';
    end if;
    return new;
  else -- DELETE
    if public.schedule_section_locked(old.week_start, sec_old) then
      raise exception '% is locked for the week of % — unlock it in Set Schedule to change it.', label, old.week_start
        using errcode = 'check_violation';
    end if;
    return old;
  end if;
end
$$;

-- Checks (read-only):
--   1) cells with and without a person:
--        select 'template' as src, group_key, count(*) as cells, count(*) filter (where staff_id is null) as no_person
--          from public.placeholder_schedule group by group_key
--        union all
--        select 'weeks', group_key, count(*), count(*) filter (where staff_id is null)
--          from public.weekly_placeholder_schedules group by group_key
--        order by 1, 2;
--   2) week cells written for someone who isn't in that slot now — left without a person
--      (on 21 Dec: older weeks only — Hector, Ajuma, Oryan, Lenis and the pre-November
--      Kitchen order). Blank stored names are rows past the end of a roster:
--        select w.group_key, w.slot_index, w.slot_name as stored_name, r.staff_name as shown_now,
--               count(*) as cells, min(w.week_start) as first_week, max(w.week_start) as last_week
--          from public.weekly_placeholder_schedules w
--          left join public.slot_roster() r on r.group_key = w.group_key and r.slot_index = w.slot_index
--         where w.staff_id is null and coalesce(w.slot_name, '') <> ''
--         group by 1, 2, 3, 4 order by 1, 2, 6;
--      and this must return no rows (a person on a cell written for someone else):
--        select w.week_start, w.group_key, w.slot_index, w.slot_name, s.name
--          from public.weekly_placeholder_schedules w join public.staff s on s.id = w.staff_id
--         where coalesce(w.slot_name, '') not in ('', s.name);
--   3) ties in a grid's order (none, once 2026-12-22_grid_positions.sql has run):
--        select r.role, r.sort_order, string_agg(s.name, ', ' order by s.name collate "C") as people
--          from public.staff_roles r join public.staff s on s.id = r.staff_id
--         where r.role in ('BOH','Kitchen','Management')
--         group by r.role, r.sort_order having count(*) > 1;
--   4) the roster as the database now reads it (must match the grids on screen):
--        select * from public.slot_roster() order by 1, 2;
--   5) triggers present and ENABLED ('O'):
--        select tgrelid::regclass, tgname, tgenabled from pg_trigger
--         where tgrelid in ('public.placeholder_schedule'::regclass, 'public.weekly_placeholder_schedules'::regclass)
--           and not tgisinternal order by 1, 2;

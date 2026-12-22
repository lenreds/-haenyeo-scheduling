-- BOH / Kitchen / Management grids: give every person their own row number (0, 1, 2 …).
-- Run in the Supabase SQL editor BEFORE migration 0032. Safe to run more than once, and
-- safe whether or not Hector has been added yet. Emails nobody. Changes only
-- staff_roles.sort_order, plus one name: a BOH person saved as "hector" (any capitals or
-- stray spaces) becomes "Hector". No shift is touched. All of it happens, or none of it.
--
-- Why: the grids read shifts by row number, and the Staff tab saves a person's position as
-- "how many rows are on screen". That only works while the saved numbers are 0, 1, 2 …
-- with no gaps. On 21 Dec they weren't (BOH: Freddy 2, Temo 2 · Kitchen: 0, 2, 3, 5), so:
--   - adding Hector saves him as 2 as well, a three-way tie: he can land above Temo, and
--     Temo's shifts then show under Hector's name;
--   - saving Charles on the Staff tab would tie him with Jason in the same way.
--
-- It refuses to run (and changes nothing) if someone it doesn't know is on a grid, or if a
-- row from this week on was last saved under a different name than the order below.

do $$
declare
  want jsonb := '[
    {"role":"BOH","gk":"boh","name":"Freddy","pos":0},
    {"role":"BOH","gk":"boh","name":"Temo","pos":1},
    {"role":"BOH","gk":"boh","name":"Hector","pos":2},
    {"role":"Kitchen","gk":"kitchen","name":"Jenny","pos":0},
    {"role":"Kitchen","gk":"kitchen","name":"Kelvin","pos":1},
    {"role":"Kitchen","gk":"kitchen","name":"Jason","pos":2},
    {"role":"Kitchen","gk":"kitchen","name":"Charles","pos":3},
    {"role":"Management","gk":"management","name":"Jon","pos":0},
    {"role":"Management","gk":"management","name":"Len","pos":1}
  ]';
  this_week date := date_trunc('week', now() at time zone 'America/New_York')::date;
  problem text;
  typed text;
begin
  -- 22 Dec: Hector was saved on the Staff tab as "hector". Fixed here, not by renaming him
  -- in the app: the Staff tab moves a renamed person to the end of the grid. The other SQL
  -- files look for "Hector" exactly. Same staff record, same ID.
  select string_agg(s.name, ', ' order by s.name) into problem
    from public.staff s where lower(btrim(s.name)) = 'hector' having count(*) > 1;
  if problem is not null then
    raise exception 'Nothing changed. There is more than one Hector: %. Tell Claude Code.', problem;
  end if;
  select s.name into typed
    from public.staff s join public.staff_roles r on r.staff_id = s.id and r.role = 'BOH'
   where lower(btrim(s.name)) = 'hector' and s.name <> 'Hector';
  if typed is not null then
    update public.staff set name = 'Hector' where name = typed;
    -- shifts saved in his row since then carry the name as typed
    update public.weekly_placeholder_schedules set slot_name = 'Hector' where group_key = 'boh' and slot_name = typed;
  end if;

  select string_agg(s.name || ' (' || r.role || ')', ', ' order by r.role, s.name) into problem
    from public.staff_roles r
    join public.staff s on s.id = r.staff_id
   where r.role in ('BOH', 'Kitchen', 'Management')
     and not exists (select 1 from jsonb_array_elements(want) w where w ->> 'role' = r.role and w ->> 'name' = s.name);
  if problem is not null then
    raise exception 'Nothing changed. Not in this file''s list: %. Tell Claude Code.', problem;
  end if;

  select string_agg(distinct c.group_key || ' row ' || (c.slot_index + 1) || ' was saved as ' || c.slot_name, '; ') into problem
    from public.weekly_placeholder_schedules c
   where c.week_start >= this_week
     and coalesce(c.slot_name, '') <> ''
     and not exists (select 1 from jsonb_array_elements(want) w
                      where w ->> 'gk' = c.group_key and (w ->> 'pos')::int = c.slot_index and w ->> 'name' = c.slot_name);
  if problem is not null then
    raise exception 'Nothing changed. The saved schedule disagrees with this order: %. Tell Claude Code.', problem;
  end if;

  update public.staff_roles r
     set sort_order = (w ->> 'pos')::smallint
    from jsonb_array_elements(want) w, public.staff s
   where s.name = w ->> 'name' and r.staff_id = s.id and r.role = w ->> 'role'
     and r.sort_order is distinct from (w ->> 'pos')::smallint;
end $$;

-- Check (read-only): each grid counts 0, 1, 2 … with no repeats, in the order on screen.
select r.role as grid, r.sort_order as position, s.name
  from public.staff_roles r join public.staff s on s.id = r.staff_id
 where r.role in ('BOH', 'Kitchen', 'Management')
 order by r.role, r.sort_order, s.name;

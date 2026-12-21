-- Migration 0033: clock settings, shift start/end times, punches and the punch audit log
-- (Clock-In round 1). Run in the Supabase SQL editor. Emails nobody; changes no existing
-- value. Idempotent — safe to run more than once.
--
-- What it adds:
--   clock_settings      one row of editable values (nothing hard-coded):
--                         early_window_minutes  5    how early before the start one may clock in
--                         auto_clockout_time    00:00 open punches close at this local time
--                         time_zone             America/New_York (to confirm)
--                         wrong_pin_tries       5    wrong PINs before that name locks …
--                         wrong_pin_lock_minutes 5   … for this long
--                         close_times           when "Close" ends, per day — the tablet
--                                               timeline only (Sun–Wed 22:30, Thu–Sat 23:30)
--   role_shift_options  start_time / end_time, both optional (empty end = "close"). Nothing is
--                       filled in: until a shift has a start time, early clock-ins are not
--                       blocked, only recorded. Fill them with supabase/fixes/…_shift_start_times.sql.
--   time_punches        one row per shift worked: clock in, clock out (to the second, never
--                       rounded), how it was made and closed, needs_review + why, the device,
--                       and a client-made unique ID so an offline re-upload can't duplicate.
--                       One open punch per person, enforced here.
--   punch_edits         the audit log: which punch, which manager, old value, new value,
--                       reason (required), when. Rows can never be changed or deleted.
--
-- Nobody writes time_punches directly: there are no insert / update / delete policies, so
-- signed-in clients can only read it (managers) — every write goes through the clock
-- functions of migration 0035, which record each manager change in punch_edits in the same
-- transaction. As a second lock, a trigger refuses any change to an existing time (or a
-- delete, or clearing needs_review) unless it comes from one of those functions. Punches are
-- never deleted, only marked deleted, so the audit log always points at something.
--
-- A staff member who has punches can't be deleted (payroll records), only made inactive.

-- clock_settings ------------------------------------------------------------------------
create table if not exists public.clock_settings (
  id                      boolean primary key default true check (id),
  early_window_minutes    integer not null default 5 check (early_window_minutes between 0 and 240),
  auto_clockout_time      time not null default '00:00',
  time_zone               text not null default 'America/New_York',
  wrong_pin_tries         integer not null default 5 check (wrong_pin_tries between 1 and 20),
  wrong_pin_lock_minutes  integer not null default 5 check (wrong_pin_lock_minutes between 1 and 240),
  close_times             jsonb not null default
    '{"mon":"22:30","tue":"22:30","wed":"22:30","thu":"23:30","fri":"23:30","sat":"23:30","sun":"22:30"}'::jsonb,
  updated_at              timestamptz not null default now(),
  updated_by              uuid
);
comment on table public.clock_settings is
  'Clock-in settings, exactly one row (id = true). Managers edit; the clock functions read.';

insert into public.clock_settings (id) values (true) on conflict (id) do nothing;

create or replace function public.clock_settings_check()
returns trigger
language plpgsql
as $$
declare
  k text;
begin
  if not exists (select 1 from pg_timezone_names where name = new.time_zone) then
    raise exception 'clock_settings: unknown time zone %', new.time_zone using errcode = 'check_violation';
  end if;
  if jsonb_typeof(new.close_times) <> 'object' then
    raise exception 'clock_settings: close_times must be an object of day -> HH:MM' using errcode = 'check_violation';
  end if;
  foreach k in array array['mon','tue','wed','thu','fri','sat','sun'] loop
    if coalesce(new.close_times ->> k, '') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
      raise exception 'clock_settings: close_times.% must be HH:MM (24-hour)', k using errcode = 'check_violation';
    end if;
  end loop;
  new.updated_at := now();
  return new;
end
$$;

drop trigger if exists clock_settings_check on public.clock_settings;
create trigger clock_settings_check
  before insert or update on public.clock_settings
  for each row execute function public.clock_settings_check();

alter table public.clock_settings enable row level security;
do $$ begin
  create policy clock_settings_authenticated_read on public.clock_settings
    for select to authenticated using (true);
exception when duplicate_object then null; end $$;
do $$ begin
  create policy clock_settings_authenticated_update on public.clock_settings
    for update to authenticated using (true) with check (true);
exception when duplicate_object then null; end $$;

-- shift start / end times -----------------------------------------------------------------
alter table public.role_shift_options add column if not exists start_time time;
alter table public.role_shift_options add column if not exists end_time time;
comment on column public.role_shift_options.start_time is
  'When this shift starts (0033). Empty = unknown: the clock records early clock-ins but does not block them.';
comment on column public.role_shift_options.end_time is
  'When this shift ends (0033). Empty = "close": the tablet timeline uses clock_settings.close_times.';

-- time_punches --------------------------------------------------------------------------
create table if not exists public.time_punches (
  id               uuid primary key default gen_random_uuid(),
  client_id        uuid not null unique,
  staff_id         uuid not null references public.staff(id) on delete restrict,
  clock_in         timestamptz not null,
  clock_out        timestamptz,
  source           text not null check (source in ('tablet', 'manager_edit', 'offline_import')),
  out_source       text check (out_source in ('tablet', 'manager_edit', 'offline_import', 'auto_clockout')),
  needs_review     boolean not null default false,
  review_reasons   text[] not null default '{}',
  device_id        text,
  scheduled_code   text,
  scheduled_start  timestamptz,
  reviewed_at      timestamptz,
  reviewed_by      uuid,
  deleted_at       timestamptz,
  deleted_by       uuid,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint time_punches_out_after_in check (clock_out is null or clock_out >= clock_in),
  constraint time_punches_out_source check ((clock_out is null) = (out_source is null))
);
comment on table public.time_punches is
  'One row per shift worked (Clock-In). Written only by the clock functions (0035); every manager change is in punch_edits.';
comment on column public.time_punches.client_id is
  'Made by the device that recorded the punch; unique, so an offline re-upload or CSV re-import cannot create a duplicate.';
comment on column public.time_punches.review_reasons is
  'Why it needs review: not_scheduled, auto_clockout, offline_pin_mismatch, offline_no_pin, first_pin, clock_skew.';
comment on column public.time_punches.scheduled_start is
  'The scheduled start the punch was checked against, if the shift had one.';

-- one open punch per person
create unique index if not exists time_punches_one_open
  on public.time_punches (staff_id) where clock_out is null and deleted_at is null;
create index if not exists time_punches_clock_in on public.time_punches (clock_in);
create index if not exists time_punches_staff_in on public.time_punches (staff_id, clock_in);
create index if not exists time_punches_review on public.time_punches (needs_review) where needs_review and deleted_at is null;

-- Second lock: only the clock functions (which set hmng.punch_audit for their own
-- transaction, after writing punch_edits) may change a time that's already recorded.
-- Closing an open punch (clock out) and raising a review flag need no audit row.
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

drop trigger if exists time_punches_guard on public.time_punches;
create trigger time_punches_guard
  before update or delete on public.time_punches
  for each row execute function public.time_punches_guard();

alter table public.time_punches enable row level security;
-- Read-only for signed-in clients (managers; 0034 refuses the tablet). No write policies.
do $$ begin
  create policy time_punches_authenticated_read on public.time_punches
    for select to authenticated using (true);
exception when duplicate_object then null; end $$;
revoke insert, update, delete, truncate on public.time_punches from anon, authenticated;

-- punch_edits --------------------------------------------------------------------------
create table if not exists public.punch_edits (
  id             uuid primary key default gen_random_uuid(),
  punch_id       uuid not null references public.time_punches(id) on delete restrict,
  action         text not null check (action in ('add', 'edit', 'delete', 'restore', 'resolve', 'import', 'auto_clockout')),
  manager_id     uuid,
  manager_email  text,
  old_value      jsonb,
  new_value      jsonb,
  reason         text not null check (length(btrim(reason)) between 1 and 500),
  created_at     timestamptz not null default now()
);
comment on table public.punch_edits is
  'Audit log of every change to a punch after it was recorded: who, old value, new value, why, when. Append-only.';
comment on column public.punch_edits.manager_id is
  'The signed-in manager (auth user id). Empty for the automatic midnight clock-out.';

create index if not exists punch_edits_punch on public.punch_edits (punch_id, created_at);

create or replace function public.punch_edits_append_only()
returns trigger
language plpgsql
as $$
begin
  raise exception 'punch_edits is an audit log: rows are never changed or deleted' using errcode = 'restrict_violation';
end
$$;

drop trigger if exists punch_edits_append_only on public.punch_edits;
create trigger punch_edits_append_only
  before update or delete on public.punch_edits
  for each row execute function public.punch_edits_append_only();

alter table public.punch_edits enable row level security;
do $$ begin
  create policy punch_edits_authenticated_read on public.punch_edits
    for select to authenticated using (true);
exception when duplicate_object then null; end $$;
revoke insert, update, delete, truncate on public.punch_edits from anon, authenticated;

-- Checks (read-only):
--   1) one settings row, with the defaults:
--        select * from public.clock_settings;
--   2) the new shift columns, still empty:
--        select role, code, label, start_time, end_time from public.role_shift_options
--         where role in ('BOH','Kitchen') order by role, sort_order;
--   3) no punches yet, and the triggers are present and ENABLED ('O'):
--        select (select count(*) from public.time_punches) as punches, (select count(*) from public.punch_edits) as edits;
--        select tgrelid::regclass, tgname, tgenabled from pg_trigger
--         where tgrelid in ('public.time_punches'::regclass, 'public.punch_edits'::regclass, 'public.clock_settings'::regclass)
--           and not tgisinternal order by 1, 2;

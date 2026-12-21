-- Migration 0031: room on staff records for payroll and the clock (Clock-In round 1).
-- Run in the Supabase SQL editor. Emails nobody; changes no existing value.
-- Idempotent — safe to run more than once.
--
-- What it adds:
--   staff.legal_name  "Last, First" exactly as payroll writes it. Optional; a person with
--                     no legal name still works everywhere. The display name stays
--                     staff.name: the whole app keys schedules, overrides and rosters by
--                     it, so there is no second display-name column.
--   staff_pay         hourly rate and overtime rate per person. Managers only. Empty this
--                     round (round 2 adds the pay type for flat daily rates).
--   staff_clock       per-person clock settings managers can see and change:
--                       on_clock        appears on the tablet and may clock in (default yes)
--                       no_early_limit  may clock in any time before their shift (Hector)
--                     No row = the defaults.
--   staff_pins        the PIN (bcrypt hash only, never the PIN) and the wrong-try counter.
--                     NO policies: nobody signed in can read or write it, managers
--                     included. Only the clock functions (migration 0035) touch it; a
--                     manager's Reset PIN goes through one of them.
--
-- Not added, because they already exist: email (staff.personal_email, 0005), sections
-- (staff.section + staff_roles: Freddy and Jon are already one record each, two roles),
-- role (staff.role), active (staff.active).
--
-- The tablet can't read any of this: migration 0034 shuts it out of every table.

alter table public.staff add column if not exists legal_name text;
comment on column public.staff.legal_name is
  'Payroll name, "Last, First" exactly as payroll writes it. Optional. Display name is staff.name.';

-- pay rates ------------------------------------------------------------------------
create table if not exists public.staff_pay (
  staff_id      uuid primary key references public.staff(id) on delete cascade,
  hourly_rate   numeric(8,2) check (hourly_rate is null or hourly_rate >= 0),
  overtime_rate numeric(8,2) check (overtime_rate is null or overtime_rate >= 0),
  updated_at    timestamptz not null default now()
);
comment on table public.staff_pay is
  'Pay rates per person (Clock-In round 2 uses them). Managers only; the tablet is refused by 0034.';

alter table public.staff_pay enable row level security;
do $$ begin
  create policy staff_pay_authenticated_all on public.staff_pay
    for all to authenticated using (true) with check (true);
exception when duplicate_object then null; end $$;

-- clock settings per person ------------------------------------------------------------
create table if not exists public.staff_clock (
  staff_id        uuid primary key references public.staff(id) on delete cascade,
  on_clock        boolean not null default true,
  no_early_limit  boolean not null default false,
  updated_at      timestamptz not null default now()
);
comment on table public.staff_clock is
  'Per-person clock settings. No row = on_clock true, no_early_limit false.';
comment on column public.staff_clock.on_clock is
  'Shows on the clock tablet and may clock in.';
comment on column public.staff_clock.no_early_limit is
  'May clock in any time before the scheduled start (the early window does not apply).';

alter table public.staff_clock enable row level security;
do $$ begin
  create policy staff_clock_authenticated_all on public.staff_clock
    for all to authenticated using (true) with check (true);
exception when duplicate_object then null; end $$;

-- PINs (hash only) ------------------------------------------------------------------
create table if not exists public.staff_pins (
  staff_id      uuid primary key references public.staff(id) on delete cascade,
  pin_hash      text,
  pin_set       boolean generated always as (pin_hash is not null) stored,
  pin_set_at    timestamptz,
  failed_tries  integer not null default 0,
  locked_until  timestamptz,
  updated_at    timestamptz not null default now()
);
comment on table public.staff_pins is
  'Clock PIN as a bcrypt hash, plus wrong-try lockout. No policies on purpose: only the clock functions (0035) read or write it.';

alter table public.staff_pins enable row level security;
-- Intentionally NO policies, and no table privileges for signed-in or anonymous clients.
revoke all on public.staff_pins from anon, authenticated;

-- Checks (read-only):
--   1) the column and the three tables exist, RLS on, staff_pins has no policies:
--        select relname, relrowsecurity,
--               (select count(*) from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname) as policies
--          from pg_class c join pg_namespace n on n.oid = c.relnamespace
--         where n.nspname = 'public' and relname in ('staff_pay','staff_clock','staff_pins');
--        -- expect: staff_pay t 1, staff_clock t 1, staff_pins t 0
--   2) nothing filled in yet:
--        select count(legal_name) as legal_names, (select count(*) from public.staff_pay) as pay_rows,
--               (select count(*) from public.staff_clock) as clock_rows, (select count(*) from public.staff_pins) as pins
--          from public.staff;

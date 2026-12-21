-- Migration 0034: the clock tablet's login can't read or change anything directly.
-- Run in the Supabase SQL editor. Emails nobody; changes no data. Idempotent.
--
-- Today every table's policy says "any signed-in user may do anything" — so a new
-- login for the tablet would be a full manager. This migration marks one kind of
-- signed-in user as the tablet and shuts it out of every table, without touching any
-- existing policy:
--
--   public.is_tablet()  true when the signed-in account carries app_metadata.role =
--                       'tablet'. app_metadata can only be set by you (dashboard / SQL /
--                       service key); the account cannot set or change it on itself.
--   no_tablet           a RESTRICTIVE policy on every table in public that has RLS on:
--                       whatever the other policies allow, the tablet gets nothing.
--                       Managers (every other signed-in user) keep exactly what they have.
--
-- Tables with RLS on but no policies (integration_tokens, staff_pins) stay closed to
-- everyone, as before. The tablet will reach only what the clock functions of migration
-- 0035 hand it (names, published schedules, who's in) — each of those checks is_tablet().
--
-- Not covered here (the code commit with this migration does it): the /api endpoints
-- that send emails accept any signed-in user; they now refuse the tablet too. Create the
-- tablet account only after this migration's checks 1–5 pass AND that code is live on
-- the production site.
--
-- A table added later needs its own no_tablet policy (or rerun the block below).
--
-- To undo: drop policy no_tablet on each table (the block below, with drop only).

create or replace function public.is_tablet()
returns boolean
language sql
stable
as $$
  select coalesce((auth.jwt() -> 'app_metadata' ->> 'role') = 'tablet', false);
$$;

comment on function public.is_tablet() is
  'True when the signed-in account is the clock tablet (app_metadata.role = tablet). Used by the no_tablet policies and the clock functions.';

do $$
declare
  t record;
begin
  for t in
    select c.relname
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public'
       and c.relkind in ('r', 'p')
       and c.relrowsecurity
  loop
    execute format('drop policy if exists no_tablet on public.%I', t.relname);
    execute format(
      'create policy no_tablet on public.%I as restrictive for all to authenticated '
      'using (not (select public.is_tablet())) with check (not (select public.is_tablet()))',
      t.relname
    );
  end loop;
end $$;

-- Checks (read-only).
--
--   1) every table in public, whether RLS is on, and whether it has no_tablet.
--      Any row with rls_on = false is readable by every signed-in user, the tablet
--      included — tell Claude Code before creating the tablet account:
--        select c.relname as table_name, c.relrowsecurity as rls_on,
--               exists (select 1 from pg_policies p where p.schemaname = 'public'
--                        and p.tablename = c.relname and p.policyname = 'no_tablet') as no_tablet
--          from pg_class c join pg_namespace n on n.oid = c.relnamespace
--         where n.nspname = 'public' and c.relkind in ('r','p')
--         order by rls_on, table_name;
--
--   2) AS THE TABLET, without any tablet account existing: every table reads 0 rows.
--      Run the whole block; it changes nothing and rolls back.
--        begin;
--        select set_config('request.jwt.claims',
--          '{"role":"authenticated","app_metadata":{"role":"tablet"}}', true);
--        set local role authenticated;
--        select c.relname as table_name,
--               (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from public.%I', c.relname), false, true, '')))[1]::text::int as rows_seen
--          from pg_class c join pg_namespace n on n.oid = c.relnamespace
--         where n.nspname = 'public' and c.relkind in ('r','p')
--           and has_table_privilege('authenticated', c.oid, 'select')
--         order by 2 desc, 1;
--        rollback;
--      Expect every rows_seen = 0.
--
--   3) AS A MANAGER (same block, app_metadata without the tablet role): the real counts.
--        begin;
--        select set_config('request.jwt.claims',
--          '{"role":"authenticated","app_metadata":{"provider":"email"}}', true);
--        set local role authenticated;
--        -- … the same select as in check 2 …
--        rollback;
--      Expect staff, tip_sheets, weekly_schedules … to show their usual counts.
--
--   4) views and security-definer functions in public. Expect exactly one row,
--      'definer function | rls_auto_enable': Supabase's own event trigger that turns RLS on
--      for new tables (it can't be called as a function). Anything else, tell Claude Code:
--      a view or definer function runs as its owner and would skip the no_tablet rule.
--        select 'view' as kind, table_name as name from information_schema.views where table_schema = 'public'
--        union all
--        select 'definer function', p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--         where n.nspname = 'public' and p.prosecdef
--        order by 1, 2;
--
--   5) the tablet can't write either (expect "new row violates row-level security policy"):
--        begin;
--        select set_config('request.jwt.claims',
--          '{"role":"authenticated","app_metadata":{"role":"tablet"}}', true);
--        set local role authenticated;
--        insert into public.calendar_notes (date, note) values (current_date, 'tablet write test');
--        rollback;

-- Migration 0036: run the automatic clock-out every 5 minutes (Clock-In round 1, step 3).
-- Run in the Supabase SQL editor AFTER 0035. Emails nobody. Idempotent.
--
-- Turns on pg_cron, the scheduler built into Supabase, and gives it two jobs:
--   clock-auto-clockout   every 5 minutes: public.clock_close_overdue(). A punch still open
--                         past midnight is closed AT midnight (the time in clock_settings),
--                         flagged for review. The job running a few minutes later doesn't
--                         change the recorded time.
--   clock-cron-tidy       once a day: drops the scheduler's own run log after 7 days, so
--                         it can't grow forever. Touches nothing of the app's.
--
-- If the scheduler ever stops, nothing is lost: the tablet runs the same function every
-- time it refreshes.
--
-- To undo: select cron.unschedule('clock-auto-clockout'); select cron.unschedule('clock-cron-tidy');

do $$
begin
  if to_regprocedure('public.clock_close_overdue()') is null then
    raise exception 'Run 0035_punch_rules.sql first.';
  end if;
  if to_regprocedure('cron.schedule(text,text,text)') is null then
    execute 'create extension if not exists pg_cron with schema pg_catalog';
    execute 'grant usage on schema cron to postgres';
    execute 'grant all privileges on all tables in schema cron to postgres';
  end if;
end $$;

-- Same name = replaces the job, so running this again never makes a second one.
select cron.schedule('clock-auto-clockout', '*/5 * * * *', 'select public.clock_close_overdue()');
select cron.schedule('clock-cron-tidy', '17 9 * * *', $$delete from cron.job_run_details where end_time < now() - interval '7 days'$$);

-- Checks (read-only):
--   1) both jobs, active:
--        select jobname, schedule, active from cron.job where jobname like 'clock-%' order by 1;
--   2) about 10 minutes later — the last runs, status "succeeded":
--        select j.jobname, d.status, d.return_message, d.start_time
--          from cron.job_run_details d join cron.job j on j.jobid = d.jobid
--         where j.jobname = 'clock-auto-clockout' order by d.start_time desc limit 3;

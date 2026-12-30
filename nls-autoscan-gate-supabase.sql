-- ============================================================================
-- Gate the four daily NLS/24h autoscans to race windows, and seed the verified
-- 2027 calendar used by those gates.
--
-- Project: esvvzgxqnfszhttdkuzc
-- Idempotent. Safe to re-run. Does NOT change live timing, grid, archive or
-- cleanup jobs. Does NOT update stint9_schedule_sources (still the 2026 PDFs).
-- Does NOT insert session times into stint9_schedule_windows.
--
-- Manual triggers stay ungated:
--   select public.stint9_run_nls_driver_scrape();
--   select public.stint9_run_nls_entrylist_scrape();
--   select public.stint9_run_schedule_scrape();
--   select public.stint9_run_24h_pdf_scrape();
--   POST the matching edge functions directly.
--
-- Cron keeps the existing UTC times of day, but now calls the maybe_* gates:
--   stint9_nls_driver_autoscan    0 4 * * *   results: NLS race day .. +2
--   stint9_nls_entries_autoscan   0 5 * * *   entries: NLS -7 .. +1
--   stint9_nls_schedule_autoscan  0 6 * * *   Zeitplan: NLS -30 .. +1
--                                            + Monday discovery if no future NLS date
--   stint9_24h_pdf_autoscan      15 6 * * *   24h events only, -45 .. +2
--
-- Dates are compared in Europe/Berlin, matching the race calendar.
-- ============================================================================

create table if not exists public.stint9_race_calendar (
  event_key   text primary key,
  kind        text not null check (kind in ('nls', '24h')),
  slug        text,
  name        text,
  start_date  date not null,
  end_date    date not null,
  source_url  text not null,
  check (end_date >= start_date)
);

alter table public.stint9_race_calendar enable row level security;
drop policy if exists race_calendar_read on public.stint9_race_calendar;
create policy race_calendar_read on public.stint9_race_calendar
  for select to anon, authenticated using (true);
grant select on public.stint9_race_calendar to anon, authenticated;

-- Verified 2026 dates already used by the live app, plus the official 2027
-- calendar. ON CONFLICT updates the gating row only; 2026 UI tables are not
-- rewritten here.
insert into public.stint9_race_calendar
  (event_key, kind, slug, name, start_date, end_date, source_url)
values
  -- 2026 NLS (from live stint9_nls_races / stint9_event_rounds)
  ('nls-2026-03-21', 'nls', 'NLS2',  '58. ADAC Barbarossapreis (4h)',                 '2026-03-21', '2026-03-21', 'https://www.nuerburgring-langstrecken-serie.de/language/de/termine-adac-ravenol-nuerburgring-langstrecken-serie-2026/'),
  ('nls-2026-04-11', 'nls', 'NLS3',  '57. Adenauer ADAC Rundstrecken-Trophy (4h)',    '2026-04-11', '2026-04-11', 'https://www.nuerburgring-langstrecken-serie.de/language/de/termine-adac-ravenol-nuerburgring-langstrecken-serie-2026/'),
  ('nls-2026-06-20', 'nls', 'NLS6',  '1. ADAC Eifel Trophy (4h)',                    '2026-06-20', '2026-06-20', 'https://www.nuerburgring-langstrecken-serie.de/language/de/termine-adac-ravenol-nuerburgring-langstrecken-serie-2026/'),
  ('nls-2026-08-01', 'nls', 'NLS7',  'KW 6h ADAC Ruhr-Pokal-Rennen',                 '2026-08-01', '2026-08-01', 'https://www.nuerburgring-langstrecken-serie.de/language/de/termine-adac-ravenol-nuerburgring-langstrecken-serie-2026/'),
  ('nls-2026-09-12', 'nls', 'NLS8',  '65. ADAC Reinoldus-Langstreckenrennen (4h)',   '2026-09-12', '2026-09-12', 'https://www.nuerburgring-langstrecken-serie.de/language/de/termine-adac-ravenol-nuerburgring-langstrecken-serie-2026/'),
  ('nls-2026-09-13', 'nls', 'NLS9',  '66. ADAC ACAS Cup (4h)',                       '2026-09-13', '2026-09-13', 'https://www.nuerburgring-langstrecken-serie.de/language/de/termine-adac-ravenol-nuerburgring-langstrecken-serie-2026/'),
  ('nls-2026-10-10', 'nls', 'NLS10', '2. NLS Sportwarte-Trophy (4h)',                '2026-10-10', '2026-10-10', 'https://www.nuerburgring-langstrecken-serie.de/language/de/termine-adac-ravenol-nuerburgring-langstrecken-serie-2026/'),
  -- 2026 24h events (schedule_windows / event_rounds)
  ('24h-2026-qualifiers', '24h', '24hQ', 'ADAC 24h Nürburgring Qualifiers', '2026-04-17', '2026-04-19', 'https://www.24h-rennen.de/termine/'),
  ('24h-2026-race',       '24h', '24h',  'ADAC RAVENOL 24h Nürburgring',    '2026-05-14', '2026-05-17', 'https://www.24h-rennen.de/termine/'),
  -- 2027 NLS — https://nuerburgring.de/news/tickets-fuer-die-nls-saison-2027-ab-sofort-erhaeltlich
  ('nls-2027-03-20', 'nls', 'NLS1', 'NLS1', '2027-03-20', '2027-03-20', 'https://nuerburgring.de/news/tickets-fuer-die-nls-saison-2027-ab-sofort-erhaeltlich'),
  ('nls-2027-04-17', 'nls', 'NLS2', 'NLS2', '2027-04-17', '2027-04-17', 'https://nuerburgring.de/news/tickets-fuer-die-nls-saison-2027-ab-sofort-erhaeltlich'),
  ('nls-2027-07-03', 'nls', 'NLS3', 'NLS3', '2027-07-03', '2027-07-03', 'https://nuerburgring.de/news/tickets-fuer-die-nls-saison-2027-ab-sofort-erhaeltlich'),
  ('nls-2027-08-07', 'nls', 'NLS4', 'NLS4 (6h)', '2027-08-07', '2027-08-07', 'https://nuerburgring.de/news/tickets-fuer-die-nls-saison-2027-ab-sofort-erhaeltlich'),
  ('nls-2027-09-11', 'nls', 'NLS5', 'NLS5', '2027-09-11', '2027-09-11', 'https://nuerburgring.de/news/tickets-fuer-die-nls-saison-2027-ab-sofort-erhaeltlich'),
  ('nls-2027-09-12', 'nls', 'NLS6', 'NLS6', '2027-09-12', '2027-09-12', 'https://nuerburgring.de/news/tickets-fuer-die-nls-saison-2027-ab-sofort-erhaeltlich'),
  ('nls-2027-09-25', 'nls', 'NLS7', 'NLS7', '2027-09-25', '2027-09-25', 'https://nuerburgring.de/news/tickets-fuer-die-nls-saison-2027-ab-sofort-erhaeltlich'),
  ('nls-2027-10-09', 'nls', 'NLS8', 'NLS8', '2027-10-09', '2027-10-09', 'https://nuerburgring.de/news/tickets-fuer-die-nls-saison-2027-ab-sofort-erhaeltlich'),
  -- 2027 24h — https://www.24h-rennen.de/2026/12/15/zeitplaene-2027/
  ('24h-2027-prolog',     '24h', '24hP',  'ADAC 24h Nürburgring Prolog',     '2027-04-02', '2027-04-04', 'https://www.24h-rennen.de/2026/12/15/zeitplaene-2027/'),
  ('24h-2027-qualifiers', '24h', '24hQ',  'ADAC 24h Nürburgring Qualifiers','2027-04-30', '2027-05-02', 'https://www.24h-rennen.de/2026/12/15/zeitplaene-2027/'),
  ('24h-2027-race',       '24h', '24h',   'ADAC RAVENOL 24h Nürburgring',   '2027-05-27', '2027-05-30', 'https://www.24h-rennen.de/2026/12/15/zeitplaene-2027/')
on conflict (event_key) do update set
  kind = excluded.kind,
  slug = excluded.slug,
  name = excluded.name,
  start_date = excluded.start_date,
  end_date = excluded.end_date,
  source_url = excluded.source_url;

-- Archive slug/name lookup. Insert 2027 rows only; never overwrite 2026.
-- Official 2027 race titles are not published yet, so the name is the round
-- label. The schedule scraper will fill real titles once a 2027 calendar page
-- exists. Practice-day rows are left to that scraper (needs a Zeitplan).
insert into public.stint9_event_rounds (event_date, slug, name)
values
  ('2027-03-20', 'NLS1',  'NLS1'),
  ('2027-04-17', 'NLS2',  'NLS2'),
  ('2027-07-03', 'NLS3',  'NLS3'),
  ('2027-08-07', 'NLS4',  'NLS4 (6h)'),
  ('2027-09-11', 'NLS5',  'NLS5'),
  ('2027-09-12', 'NLS6',  'NLS6'),
  ('2027-09-25', 'NLS7',  'NLS7'),
  ('2027-10-09', 'NLS8',  'NLS8'),
  ('2027-04-03', '24hP1', 'ADAC 24h Nürburgring Prolog — Race 1'),
  ('2027-04-04', '24hP2', 'ADAC 24h Nürburgring Prolog — Race 2'),
  ('2027-05-01', '24hQ1', 'ADAC 24h Nürburgring Qualifiers — Race 1'),
  ('2027-05-02', '24hQ2', 'ADAC 24h Nürburgring Qualifiers — Race 2')
on conflict (event_date) do nothing;

create or replace function public.stint9_berlin_today()
  returns date
  language sql
  stable
  set search_path to 'public', 'pg_temp'
as $$
  select (timezone('Europe/Berlin', now()))::date;
$$;

create or replace function public.stint9_race_window_open(
  p_kind text,
  p_before integer,
  p_after integer
) returns boolean
  language sql
  stable
  set search_path to 'public', 'pg_temp'
as $$
  select exists (
    select 1
    from public.stint9_race_calendar
    where kind = p_kind
      and public.stint9_berlin_today()
          between (start_date - p_before) and (end_date + p_after)
  );
$$;

create or replace function public.stint9_has_future_race(p_kind text)
  returns boolean
  language sql
  stable
  set search_path to 'public', 'pg_temp'
as $$
  select exists (
    select 1
    from public.stint9_race_calendar
    where kind = p_kind
      and end_date >= public.stint9_berlin_today()
  );
$$;

-- Keep the existing ungated POST helpers for manual use.
create or replace function public.stint9_run_nls_driver_scrape()
  returns void language plpgsql set search_path to 'public', 'pg_temp'
as $$
begin
  perform net.http_post(
    url := 'https://esvvzgxqnfszhttdkuzc.supabase.co/functions/v1/nls-driver-scrape',
    headers := '{"Content-Type":"application/json"}'::jsonb,
    body := '{}'::jsonb
  );
end;
$$;

create or replace function public.stint9_run_nls_entrylist_scrape()
  returns void language plpgsql set search_path to 'public', 'pg_temp'
as $$
begin
  perform net.http_post(
    url := 'https://esvvzgxqnfszhttdkuzc.supabase.co/functions/v1/nls-entrylist-scrape',
    headers := '{"Content-Type":"application/json"}'::jsonb,
    body := '{}'::jsonb
  );
end;
$$;

create or replace function public.stint9_run_schedule_scrape()
  returns void language plpgsql set search_path to 'public', 'pg_temp'
as $$
begin
  perform net.http_post(
    url := 'https://esvvzgxqnfszhttdkuzc.supabase.co/functions/v1/nls-schedule-scrape',
    headers := '{"Content-Type":"application/json"}'::jsonb,
    body := '{}'::jsonb
  );
end;
$$;

create or replace function public.stint9_run_24h_pdf_scrape()
  returns void language plpgsql set search_path to 'public', 'pg_temp'
as $$
begin
  perform net.http_post(
    url := 'https://esvvzgxqnfszhttdkuzc.supabase.co/functions/v1/nls-24h-pdf-scrape',
    headers := '{"Content-Type":"application/json"}'::jsonb,
    body := '{}'::jsonb
  );
end;
$$;

-- Results PDFs appear after the race. NLS only: this job does not cover 24h
-- unless a series='24h' results_url row is seeded by hand.
create or replace function public.stint9_maybe_nls_driver_scrape()
  returns void language plpgsql set search_path to 'public', 'pg_temp'
as $$
begin
  if public.stint9_race_window_open('nls', 0, 2) then
    perform public.stint9_run_nls_driver_scrape();
  end if;
end;
$$;

-- Entry lists are published in the days before a round and revised until race day.
create or replace function public.stint9_maybe_nls_entrylist_scrape()
  returns void language plpgsql set search_path to 'public', 'pg_temp'
as $$
begin
  if public.stint9_race_window_open('nls', 7, 1) then
    perform public.stint9_run_nls_entrylist_scrape();
  end if;
end;
$$;

-- Zeitplan is published weeks ahead and feeds live-timing windows, so this
-- job gets a longer lead than the results scrape. It is also how new NLS
-- dates/session times are discovered: if no future NLS date is stored, run
-- once on Mondays instead of staying silent forever.
create or replace function public.stint9_maybe_schedule_scrape()
  returns void language plpgsql set search_path to 'public', 'pg_temp'
as $$
begin
  if public.stint9_race_window_open('nls', 30, 1) then
    perform public.stint9_run_schedule_scrape();
  elsif (not public.stint9_has_future_race('nls'))
        and extract(isodow from public.stint9_berlin_today()) = 1 then
    perform public.stint9_run_schedule_scrape();
  end if;
end;
$$;

-- 24h timetable PDFs are published months earlier than NLS Zeitplans.
-- Gate on 24h events only (Prolog, Qualifiers, 24h race).
create or replace function public.stint9_maybe_24h_pdf_scrape()
  returns void language plpgsql set search_path to 'public', 'pg_temp'
as $$
begin
  if public.stint9_race_window_open('24h', 45, 2) then
    perform public.stint9_run_24h_pdf_scrape();
  end if;
end;
$$;

select cron.schedule('stint9_nls_driver_autoscan', '0 4 * * *',
  'select public.stint9_maybe_nls_driver_scrape();');
select cron.schedule('stint9_nls_entries_autoscan', '0 5 * * *',
  'select public.stint9_maybe_nls_entrylist_scrape();');
select cron.schedule('stint9_nls_schedule_autoscan', '0 6 * * *',
  'select public.stint9_maybe_schedule_scrape();');
select cron.schedule('stint9_24h_pdf_autoscan', '15 6 * * *',
  'select public.stint9_maybe_24h_pdf_scrape();');

-- ----------------------------------------------------------------------------
-- ROLLBACK (run only to undo this change; not part of the apply path)
--
-- select cron.schedule('stint9_nls_driver_autoscan', '0 4 * * *',
--   'select public.stint9_run_nls_driver_scrape();');
-- select cron.schedule('stint9_nls_entries_autoscan', '0 5 * * *',
--   'select public.stint9_run_nls_entrylist_scrape();');
-- select cron.schedule('stint9_nls_schedule_autoscan', '0 6 * * *',
--   'select public.stint9_run_schedule_scrape();');
-- select cron.schedule('stint9_24h_pdf_autoscan', '15 6 * * *',
--   'select public.stint9_run_24h_pdf_scrape();');
-- drop function if exists public.stint9_maybe_nls_driver_scrape();
-- drop function if exists public.stint9_maybe_nls_entrylist_scrape();
-- drop function if exists public.stint9_maybe_schedule_scrape();
-- drop function if exists public.stint9_maybe_24h_pdf_scrape();
-- drop function if exists public.stint9_race_window_open(text, integer, integer);
-- drop function if exists public.stint9_has_future_race(text);
-- drop function if exists public.stint9_berlin_today();
-- delete from public.stint9_event_rounds
--   where event_date >= date '2027-01-01' and event_date < date '2028-01-01';
-- drop table if exists public.stint9_race_calendar;
-- ----------------------------------------------------------------------------

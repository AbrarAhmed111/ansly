-- Ansly Job Discovery.
-- job_boards / job_postings: shared, backend-managed ATS board directory and posting cache. Written and read only by
-- the FastAPI service with its server credential; no end-user role may touch them directly.
-- job_discovery_profiles / job_discovery_runs / job_user_states: user-owned search criteria, run history, and each
-- user's own state for a shared posting (saved, hidden, clicked, applied, outreach).

create table public.job_boards (
  id uuid primary key default gen_random_uuid(),
  provider text not null check (provider in ('greenhouse', 'lever', 'ashby')),
  board_key text not null check (board_key ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$'),
  company_name text not null check (length(company_name) between 1 and 300),
  official_careers_url text check (official_careers_url is null or length(official_careers_url) <= 2000),
  verification_status text not null default 'nominated'
    check (verification_status in ('nominated', 'verified', 'failing', 'disabled')),
  is_enabled boolean not null default true,
  last_checked_at timestamptz,
  last_success_at timestamptz,
  last_error_at timestamptz,
  last_error_code text check (last_error_code is null or length(last_error_code) <= 60),
  next_check_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint job_boards_provider_key_unique unique (provider, board_key)
);

create trigger job_boards_set_updated_at
  before update on public.job_boards
  for each row execute function public.set_updated_at();

create index job_boards_due_idx on public.job_boards (is_enabled, next_check_at);

create table public.job_postings (
  id uuid primary key default gen_random_uuid(),
  board_id uuid not null references public.job_boards (id) on delete cascade,
  external_id text not null check (length(external_id) between 1 and 200),
  canonical_url text not null check (length(canonical_url) between 1 and 2000),
  application_url text check (application_url is null or length(application_url) <= 2000),
  title text not null check (length(title) between 1 and 300),
  company_name text not null check (length(company_name) between 1 and 300),
  location text check (location is null or length(location) <= 300),
  work_mode text not null default 'unknown' check (work_mode in ('remote', 'hybrid', 'onsite', 'unknown')),
  regions text[] not null default '{}',
  visa_status text not null default 'unknown'
    check (visa_status in ('sponsorship_offered', 'no_sponsorship', 'authorization_required', 'unknown')),
  employment_type text check (employment_type is null or length(employment_type) <= 100),
  department text check (department is null or length(department) <= 200),
  description text not null default '' check (length(description) <= 50000),
  contact_emails jsonb not null default '[]'::jsonb,
  published_at timestamptz,
  source_updated_at timestamptz,
  content_hash text not null check (length(content_hash) <= 128),
  listing_status text not null default 'active' check (listing_status in ('active', 'expired')),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  last_verified_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint job_postings_board_external_unique unique (board_id, external_id),
  constraint job_postings_canonical_url_unique unique (canonical_url)
);

create trigger job_postings_set_updated_at
  before update on public.job_postings
  for each row execute function public.set_updated_at();

create index job_postings_board_status_idx on public.job_postings (board_id, listing_status);
create index job_postings_recent_idx on public.job_postings (listing_status, last_seen_at desc);

create table public.job_discovery_profiles (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name text not null check (length(name) between 1 and 100),
  target_roles text[] not null default '{}',
  include_keywords text[] not null default '{}',
  exclude_keywords text[] not null default '{}',
  work_modes text[] not null default '{}' check (work_modes <@ array['remote', 'hybrid', 'onsite']::text[]),
  regions text[] not null default '{}',
  exclude_regions text[] not null default '{}',
  include_unknown_region boolean not null default false,
  visa_preference text not null default 'any'
    check (visa_preference in ('any', 'sponsorship_offered', 'no_authorization_required')),
  auto_outreach boolean not null default false,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger job_discovery_profiles_set_updated_at
  before update on public.job_discovery_profiles
  for each row execute function public.set_updated_at();

create unique index job_discovery_profiles_one_active_idx
  on public.job_discovery_profiles (user_id) where active;

create table public.job_discovery_runs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  status text not null default 'running' check (status in ('running', 'completed', 'failed')),
  boards_checked integer not null default 0 check (boards_checked >= 0),
  discovered_count integer not null default 0 check (discovered_count >= 0),
  updated_count integer not null default 0 check (updated_count >= 0),
  expired_count integer not null default 0 check (expired_count >= 0),
  duplicates_skipped integer not null default 0 check (duplicates_skipped >= 0),
  errors_count integer not null default 0 check (errors_count >= 0),
  summary jsonb not null default '{}'::jsonb,
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, id)
);

create index job_discovery_runs_user_started_idx on public.job_discovery_runs (user_id, started_at desc);

create table public.job_user_states (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  posting_id uuid not null references public.job_postings (id) on delete cascade,
  saved boolean not null default false,
  hidden boolean not null default false,
  clicked_at timestamptz,
  applied_at timestamptz,
  outreach_id uuid,
  outreach_status text check (outreach_status is null or outreach_status in ('sent', 'draft', 'needs_review', 'failed')),
  outreach_sent_at timestamptz,
  notes text check (notes is null or length(notes) <= 2000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint job_user_states_user_posting_unique unique (user_id, posting_id),
  constraint job_user_states_outreach_fkey foreign key (user_id, outreach_id)
    references public.job_outreach_drafts (user_id, id) on delete set null (outreach_id)
);

create trigger job_user_states_set_updated_at
  before update on public.job_user_states
  for each row execute function public.set_updated_at();

create index job_user_states_user_idx on public.job_user_states (user_id, posting_id);

-- Row-level security -----------------------------------------------------------

alter table public.job_discovery_profiles enable row level security;
alter table public.job_discovery_runs enable row level security;
alter table public.job_user_states enable row level security;

create policy "Users read own discovery profiles" on public.job_discovery_profiles
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "Users insert own discovery profiles" on public.job_discovery_profiles
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "Users update own discovery profiles" on public.job_discovery_profiles
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "Users delete own discovery profiles" on public.job_discovery_profiles
  for delete to authenticated using ((select auth.uid()) = user_id);

create policy "Users read own discovery runs" on public.job_discovery_runs
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "Users insert own discovery runs" on public.job_discovery_runs
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "Users update own discovery runs" on public.job_discovery_runs
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

create policy "Users read own job states" on public.job_user_states
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "Users insert own job states" on public.job_user_states
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "Users update own job states" on public.job_user_states
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "Users delete own job states" on public.job_user_states
  for delete to authenticated using ((select auth.uid()) = user_id);

revoke all on public.job_discovery_profiles from anon;
revoke all on public.job_discovery_runs from anon;
revoke all on public.job_user_states from anon;
grant select, insert, update, delete on public.job_discovery_profiles to authenticated;
grant select, insert, update on public.job_discovery_runs to authenticated;
grant select, insert, update, delete on public.job_user_states to authenticated;

-- Shared source tables: RLS on, no user policies, no client privileges. Service credential only.
alter table public.job_boards enable row level security;
alter table public.job_postings enable row level security;
revoke all on public.job_boards from anon, authenticated;
revoke all on public.job_postings from anon, authenticated;

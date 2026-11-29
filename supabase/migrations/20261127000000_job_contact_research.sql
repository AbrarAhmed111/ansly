-- Job Discovery: "Find Direct Contact".
-- contact_research: shared, server-only cache of public recruitment contacts per company (and per role at that
-- company), with the evidence for each contact. Written and read only by the API with its server credential, like
-- job_boards / job_postings, so one search serves every user who looks at that company.
-- job_contact_actions: what each user did with a contact (saved it, marked it verified). Owner-only.

create table public.contact_research (
  id uuid primary key default gen_random_uuid(),
  research_key text not null unique check (length(research_key) between 1 and 400),
  scope text not null check (scope in ('company', 'role')),
  company_name text not null check (length(company_name) between 1 and 300),
  company_domain text check (company_domain is null or length(company_domain) <= 253),
  role_title text check (role_title is null or length(role_title) <= 300),
  status text not null default 'running' check (status in ('running', 'completed', 'partial', 'failed')),
  contacts jsonb not null default '[]'::jsonb,
  sources jsonb not null default '[]'::jsonb,
  search_provider text check (search_provider is null or length(search_provider) <= 40),
  queries_used integer not null default 0 check (queries_used >= 0),
  pages_read integer not null default 0 check (pages_read >= 0),
  error_code text check (error_code is null or length(error_code) <= 60),
  started_at timestamptz not null default now(),
  heartbeat_at timestamptz not null default now(),
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger contact_research_set_updated_at
  before update on public.contact_research
  for each row execute function public.set_updated_at();

alter table public.contact_research enable row level security;
revoke all on public.contact_research from anon, authenticated;

create table public.job_contact_actions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  posting_id uuid not null references public.job_postings (id) on delete cascade,
  contact_key text not null check (length(contact_key) between 1 and 300),
  contact jsonb not null default '{}'::jsonb,
  saved boolean not null default false,
  verified_by_user boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint job_contact_actions_unique unique (user_id, posting_id, contact_key)
);

create trigger job_contact_actions_set_updated_at
  before update on public.job_contact_actions
  for each row execute function public.set_updated_at();

alter table public.job_contact_actions enable row level security;

create policy "Users read own contact actions" on public.job_contact_actions
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "Users insert own contact actions" on public.job_contact_actions
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "Users update own contact actions" on public.job_contact_actions
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "Users delete own contact actions" on public.job_contact_actions
  for delete to authenticated using ((select auth.uid()) = user_id);

revoke all on public.job_contact_actions from anon;
grant select, insert, update, delete on public.job_contact_actions to authenticated;

-- The employer's own website for a posting, when the listing makes it clear (a link or email on the company's domain,
-- or a domain confirmed by contact research). Null when unknown; never guessed from the name alone.
alter table public.job_postings
  add column if not exists company_website text
    check (company_website is null or (length(company_website) <= 300 and company_website ~ '^https://'));

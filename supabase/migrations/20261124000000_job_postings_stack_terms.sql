-- Job Discovery: what a result card needs without the full description, computed once when a posting is stored, so
-- search can read thousands of postings quickly.
-- stack_terms: React, Python, AWS... for match scoring. description_snippet: the first ~400 characters for the card.
-- Rows written before these columns existed get them on their source's next refresh; until then they score from the
-- title and show no snippet.
alter table public.job_postings
  add column if not exists stack_terms text[] not null default '{}',
  add column if not exists description_snippet text
    check (description_snippet is null or length(description_snippet) <= 600);
create index if not exists job_postings_stack_terms_idx on public.job_postings using gin (stack_terms);

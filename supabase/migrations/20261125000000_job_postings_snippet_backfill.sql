-- Job Discovery: give postings stored before description_snippet existed their card preview now, instead of waiting
-- for their source's next refresh. Same rule as the API: whitespace collapsed, first ~400 characters, cut at a word.
with cleaned as (
  select id, btrim(regexp_replace(description, '\s+', ' ', 'g')) as text
  from public.job_postings
  where description_snippet is null and description <> ''
)
update public.job_postings p
set description_snippet = case
  when length(c.text) <= 400 then c.text
  else regexp_replace(left(c.text, 400), '\s+\S*$', '') || '…'
end
from cleaned c
where p.id = c.id and c.text <> '';

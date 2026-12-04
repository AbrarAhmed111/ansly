-- Role Resume Library: location versions of a role's resume, a designated default per role, and the file name
-- employers see.
--
-- - location: the city (or "Remote") a library resume is for. Null = the role's general version. Internal only:
--   used to pick the file, never shown to employers.
-- - role_default: the version attached when no version matches the job's location. Rows whose role labels match
--   (case and spacing aside) are versions of one role. Every existing library row becomes its role's default,
--   so current matching and attachments keep working with nothing re-uploaded.
-- - attachment_name: the file name employers see (no extension). Backfilled from the profile name and role label;
--   the API keeps any city name out of it.

alter table public.resumes
  add column location text check (location is null or length(location) between 1 and 80),
  add column role_default boolean not null default false,
  add column attachment_name text check (attachment_name is null or length(attachment_name) between 1 and 150);

-- One default per role: the most recently updated active row of each label.
update public.resumes r
set role_default = true
where r.role_label is not null
  and r.archived_at is null
  and not exists (
    select 1
    from public.resumes newer
    where newer.user_id = r.user_id
      and newer.role_label is not null
      and newer.archived_at is null
      and lower(btrim(newer.role_label)) = lower(btrim(r.role_label))
      and (newer.updated_at, newer.id) > (r.updated_at, r.id)
  );

-- Name_Role, e.g. Muhammad_Abrar_Ahmed_Senior_Full_Stack_Engineer. Without a profile name: Role_Resume.
update public.resumes r
set attachment_name = left(
  regexp_replace(
    btrim(
      concat_ws('_',
        nullif(btrim(regexp_replace(coalesce(p.full_name, ''), '[^A-Za-z0-9+#]+', '_', 'g'), '_'), ''),
        nullif(btrim(regexp_replace(r.role_label, '[^A-Za-z0-9+#]+', '_', 'g'), '_'), ''),
        case when nullif(btrim(coalesce(p.full_name, '')), '') is null then 'Resume' end
      ),
      '_'
    ),
    '_+', '_', 'g'
  ),
  140
)
from public.profiles p
where p.id = r.user_id
  and r.role_label is not null
  and r.attachment_name is null;

-- Resolving a job's version reads a role's rows together.
create index resumes_library_role_idx on public.resumes (user_id, lower(btrim(role_label)))
  where role_label is not null and archived_at is null;

-- Job Discovery: stop using We Work Remotely as a source. Its listings send people through a paid step before they can
-- apply, which Ansly does not want to surface.
-- The board is disabled rather than deleted, so users' saved, clicked and applied history for its postings stays
-- intact; its active postings close with a reason, so search and outreach never offer them again.
update public.job_boards
set is_enabled = false, verification_status = 'disabled'
where provider = 'weworkremotely';

update public.job_postings
set listing_status = 'expired', expired_reason = 'source_removed', last_verified_at = now()
where listing_status = 'active'
  and board_id in (select id from public.job_boards where provider = 'weworkremotely');

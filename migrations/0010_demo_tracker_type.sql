-- The Demo tracker in the schema (spec next-ui-build-1, B14): trackers'
-- integration_type allows 'demo' besides Azure DevOps and Jira, so the seed
-- script and the tests store a Demo tracker as what it is. Nothing changes on
-- the server: the registry offers 'demo' only with WORKTIMER_DEMO=1, which is
-- never set there. Any other type is still refused.
--
-- The check is 0001's inline column check, which Postgres named
-- trackers_integration_type_check (looked up in pg_constraint).

set local role worktimer_owner;

alter table trackers
    drop constraint trackers_integration_type_check,
    add constraint trackers_integration_type_check
        check (integration_type in ('devops', 'jira', 'demo'));

reset role;

-- WorkTimer 6.4.0 drops the to-do Tasks feature: its page went first, now its
-- table. Its row-level security policy, updated-at trigger, indexes, identity
-- sequence and grants go with it. An import skips the tasks an older export or
-- a 5.x file still has. Tracker work items (the Board's and the Hierarchy's
-- tasks) live in work_items and are untouched.
--
-- No default saved query reads tasks (the defaults, PgDatabase.DEFAULT_QUERIES,
-- never had one), so none needs to go. A user's own query that does fails when
-- run, naming the missing table — it is theirs to change.

set local role worktimer_owner;

drop table tasks;

reset role;

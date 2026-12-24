/**
 * Which backends wait for a lock that one backend of the test holds.
 *
 * The test files share one database server. A `CREATE INDEX CONCURRENTLY` in
 * any file waits for every older transaction on the server, also for one that
 * another test holds open, and pg_blocking_pids() names that holder. So the
 * bare question "does pg_blocking_pids name my backend?" finds the migrations
 * of other files.
 *
 * Such a statement waits for a transaction to end (wait event "virtualxid"). A
 * statement that needs a row or table of the test waits for that lock (wait
 * event "transactionid", "tuple", "relation" or "advisory"), and only the
 * test's own statements touch its schema.
 */

/** SQL condition on a pg_stat_activity row: it waits for a row, table or advisory lock that backend $1 holds. */
export const WAITS_ON_LOCK_OF_1 = "wait_event_type = 'Lock' AND wait_event <> 'virtualxid' AND $1 = ANY(pg_blocking_pids(pid))";

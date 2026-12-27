/**
 * Scheduler leader election — the single owner of the Postgres advisory lock
 * used by every recurring tick loop in the server.
 *
 * Why this lives here
 * ───────────────────
 * In an HA deployment several host instances run the same tick loops. Without
 * coordination they would all fire the same scheduled work (double-publish,
 * double-dispatch). A Postgres advisory lock lets exactly ONE instance be the
 * leader for a tick; everyone else no-ops until the next interval. The lock is
 * released between ticks so a leader crash hands off naturally.
 *
 * The lock is transaction-scoped on purpose
 * ─────────────────────────────────────────
 * An advisory lock belongs to the connection that took it, and `db` is a pool:
 * two statements may run on two connections. A session lock released from
 * another connection stays held, and from then on every tick is skipped
 * without an error until the process restarts. `pg_try_advisory_xact_lock`
 * inside a transaction pins one connection and lets Postgres release the lock
 * when that transaction ends, however it ends.
 *
 * SQLite is single-process by definition, so there is no one to coordinate
 * with and the body always runs.
 *
 * Each tick loop passes its OWN lock key, so distinct loops don't contend.
 */
import type { DbClient } from './client'

/**
 * Run `fn` only if this instance wins the leader election for `lockKey`.
 * Returns `fn`'s result when leader, or `undefined` when another instance is
 * the leader for this tick.
 *
 * `fn` keeps using the pool: the transaction exists to hold the lock, so work
 * done by `fn` commits on its own and is not rolled back when `fn` throws.
 */
export async function withSchedulerLeaderLock<T>(
  db: DbClient,
  lockKey: number,
  fn: () => Promise<T>,
): Promise<T | undefined> {
  if (db.dialect === 'sqlite') return await fn()
  return await db.transaction(async (tx) => {
    const { rows } = await tx<{ got: boolean }>`
      select pg_try_advisory_xact_lock(${lockKey}) as got
    `
    return rows[0]?.got ? await fn() : undefined
  })
}

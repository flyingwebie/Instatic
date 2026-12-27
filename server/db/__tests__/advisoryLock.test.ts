/**
 * The leader lock behind every scheduler tick.
 *
 * The Postgres block runs when `INSTATIC_TEST_POSTGRES_URL` names a throwaway
 * database (setup: `src/__tests__/server/mailQueuePostgres.test.ts`). It is
 * the test that the lock survives a busy connection pool.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createDbClient } from '..'
import { withSchedulerLeaderLock } from '../advisoryLock'
import type { DbClient } from '../client'
import { createSqliteClient } from '../sqlite'

const LOCK_KEY = 123456

/**
 * Minimal Postgres-shaped DbClient. Statements issued on the pool and inside
 * a transaction are recorded apart, because the lock only works when it is
 * taken on the transaction's own connection.
 */
function makeFakeDb(got: boolean) {
  const calls: { on: 'pool' | 'tx'; sql: string }[] = []
  let openTransactions = 0
  const client = (on: 'pool' | 'tx') =>
    (async (strings: TemplateStringsArray) => {
      calls.push({ on, sql: strings.join('?') })
      return { rows: [{ got }], rowCount: 1 }
    }) as unknown as DbClient
  const db = Object.assign(client('pool'), {
    dialect: 'postgres' as const,
    transaction: async <T>(fn: (tx: DbClient) => Promise<T>): Promise<T> => {
      openTransactions += 1
      try {
        return await fn(client('tx'))
      } finally {
        openTransactions -= 1
      }
    },
  })
  return { db, calls, openTransactions: () => openTransactions }
}

describe('withSchedulerLeaderLock', () => {
  it('takes a transaction-scoped lock and holds it while the body runs', async () => {
    const { db, calls, openTransactions } = makeFakeDb(true)
    const result = await withSchedulerLeaderLock(db, LOCK_KEY, async () => {
      expect(openTransactions()).toBe(1)
      return 'done'
    })
    expect(result).toBe('done')
    expect(openTransactions()).toBe(0)
    expect(calls.map((call) => call.on)).toEqual(['tx'])
    expect(calls[0].sql).toContain('pg_try_advisory_xact_lock')
  })

  it('skips the body and returns undefined when another instance is leader', async () => {
    const { db } = makeFakeDb(false)
    let ran = false
    const result = await withSchedulerLeaderLock(db, LOCK_KEY, async () => {
      ran = true
    })
    expect(ran).toBe(false)
    expect(result).toBeUndefined()
  })

  it('ends the transaction, and with it the lock, when the body throws', async () => {
    const { db, openTransactions } = makeFakeDb(true)
    await expect(
      withSchedulerLeaderLock(db, LOCK_KEY, async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(openTransactions()).toBe(0)
  })

  it('always runs the body on SQLite, outside a transaction', async () => {
    const db = createSqliteClient(':memory:')
    // SQLite allows one transaction at a time, so a body that opens its own
    // shows that the lock did not wrap it in another.
    const result = await withSchedulerLeaderLock(db, LOCK_KEY, () =>
      db.transaction(async (tx) => (await tx<{ n: number }>`select 42 as n`).rows[0].n),
    )
    expect(result).toBe(42)
  })
})

const url = process.env.INSTATIC_TEST_POSTGRES_URL

describe.skipIf(!url)('withSchedulerLeaderLock on Postgres', () => {
  let first: DbClient
  let second: DbClient

  beforeAll(() => {
    first = createDbClient(url ?? '').db
    second = createDbClient(url ?? '').db
  })

  afterAll(async () => {
    await first?.close()
    await second?.close()
  })

  it('keeps winning after ticks that ran while the pool was busy', async () => {
    const tick = () => withSchedulerLeaderLock(first, LOCK_KEY, async () => (await first`select 1`, 'ran'))
    for (let i = 0; i < 10; i++) {
      const load = Array.from({ length: 25 }, (_, n) => first`select pg_sleep(${0.005 * (n % 4)})`)
      expect(await tick()).toBe('ran')
      await Promise.all(load)
    }
    const { rows } = await second<{ held: number | string }>`
      select count(*) as held from pg_locks where locktype = 'advisory' and objid = ${LOCK_KEY}
    `
    expect(Number(rows[0].held)).toBe(0)
    expect(await tick()).toBe('ran')
  })

  it('lets only one instance run at a time', async () => {
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const leading = withSchedulerLeaderLock(first, LOCK_KEY, async () => {
      started.resolve()
      await finish.promise
      return 'first'
    })
    await started.promise
    expect(await withSchedulerLeaderLock(second, LOCK_KEY, async () => 'second')).toBeUndefined()
    finish.resolve()
    expect(await leading).toBe('first')
    expect(await withSchedulerLeaderLock(second, LOCK_KEY, async () => 'second')).toBe('second')
  })
})

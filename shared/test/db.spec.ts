/**
 * Proves: the transaction helper commits, rolls back on error, applies SET LOCAL timeouts, and refuses
 * anything but positive integers for them (they are interpolated, since SET LOCAL takes no parameters).
 * Also: money comes back as a string and bigint as a number.
 */
import { closeTestPool, resetDb, testPool } from '@bulk/shared/fixtures';
import { buildFilterSql, withTransaction } from '@bulk/shared/repositories';

afterAll(closeTestPool);
beforeEach(resetDb);

describe('withTransaction', () => {
  it('commits on success and rolls back on throw', async () => {
    await withTransaction(testPool(), (c) => c.query(`INSERT INTO workspaces (name) VALUES ('kept')`));
    await expect(
      withTransaction(testPool(), async (c) => {
        await c.query(`INSERT INTO workspaces (name) VALUES ('gone')`);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const r = await testPool().query(`SELECT name FROM workspaces ORDER BY name`);
    expect(r.rows.map((x) => x.name)).toEqual(['kept']);
  });

  it('applies lock_timeout and statement_timeout for the transaction only', async () => {
    const seen = await withTransaction(
      testPool(),
      async (c) =>
        (
          await c.query(
            `SELECT current_setting('lock_timeout') AS l, current_setting('statement_timeout') AS s`,
          )
        ).rows[0],
      { lockTimeoutMs: 1234, statementTimeoutMs: 5678 },
    );
    expect(seen).toEqual({ l: '1234ms', s: '5678ms' });
    const after = await testPool().query(`SELECT current_setting('lock_timeout') AS l`);
    expect(after.rows[0].l).toBe('0');
  });

  it('statement_timeout actually cancels (57014)', async () => {
    await expect(
      withTransaction(testPool(), (c) => c.query('SELECT pg_sleep(1)'), { statementTimeoutMs: 50 }),
    ).rejects.toMatchObject({ code: '57014' });
  });

  it.each([0, -1, 1.5, NaN])('rejects timeout %p before touching the DB', async (v) => {
    await expect(withTransaction(testPool(), async () => 1, { lockTimeoutMs: v })).rejects.toThrow(
      /positive integer/,
    );
  });
});

describe('type parsers', () => {
  it('numeric → string, bigint → number', async () => {
    const r = await testPool().query(`SELECT 1250.5::numeric(14,2) AS v, 42::bigint AS n`);
    expect(r.rows[0]).toEqual({ v: '1250.50', n: 42 });
  });
});

describe('buildFilterSql', () => {
  it('emits numbered parameters only, in canonical order', () => {
    const f = buildFilterSql(
      {
        stage: 'qualified',
        ownerId: 'o',
        status: 'open',
        valueMin: '1.00',
        valueMax: '2.00',
        createdFrom: 'a',
        createdTo: 'b',
      },
      5,
    );
    expect(f.sql).toBe(
      ' AND o.stage = $5 AND o.owner_id = $6::uuid AND o.status = $7 AND o.value >= $8::numeric' +
        ' AND o.value <= $9::numeric AND o.created_at >= $10::timestamptz AND o.created_at < $11::timestamptz',
    );
    expect(f.params).toEqual(['qualified', 'o', 'open', '1.00', '2.00', 'a', 'b']);
  });
  it('empty filter → no predicates', () => {
    expect(buildFilterSql({}, 1)).toEqual({ sql: '', params: [] });
  });
});

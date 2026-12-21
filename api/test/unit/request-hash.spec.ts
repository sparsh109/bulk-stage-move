/**
 * Proves: two requests that mean the same operation produce the same request_hash (and different
 * operations do not). Without canonicalisation, `valueMin: 100` vs `"100.00"` or a different key order
 * would hash differently and a client retry could create a second job.
 */
import { BulkJobService } from '../../src/services/bulk-job.service';

const WS = '11111111-1111-4111-8111-111111111111';
const { canonicalizeFilter, requestHash } = BulkJobService;

describe('BulkJobService.canonicalizeFilter', () => {
  it('normalises money to 2-decimal strings without floating point', () => {
    expect(canonicalizeFilter({ valueMin: 100, valueMax: '100.5' })).toEqual({
      valueMin: '100.00',
      valueMax: '100.50',
    });
    expect(canonicalizeFilter({ valueMin: '0007.1' }).valueMin).toBe('7.10');
    expect(canonicalizeFilter({ valueMax: 0.1 }).valueMax).toBe('0.10');
  });

  it('normalises dates to UTC ISO with milliseconds and lowercases ownerId', () => {
    expect(
      canonicalizeFilter({
        createdFrom: '2025-07-01T05:30:00+05:30',
        ownerId: 'ABCDEF00-0000-4000-8000-000000000001',
      }),
    ).toEqual({ ownerId: 'abcdef00-0000-4000-8000-000000000001', createdFrom: '2025-07-01T00:00:00.000Z' });
  });

  it('emits keys in fixed order and omits absent ones', () => {
    const c = canonicalizeFilter({
      createdTo: '2026-01-01T00:00:00Z',
      status: 'open',
      valueMax: 5,
      stage: 'qualified',
    });
    expect(Object.keys(c)).toEqual(['stage', 'status', 'valueMax', 'createdTo']);
  });
});

describe('BulkJobService.requestHash', () => {
  const h = (filter: Parameters<typeof canonicalizeFilter>[0], target = 'proposal_sent', ws = WS) =>
    requestHash(ws, canonicalizeFilter(filter), target);

  it('{valueMin: 100} and {valueMin: "100.00"} hash equal', () => {
    expect(h({ valueMin: 100 })).toBe(h({ valueMin: '100.00' }));
  });

  it('request key order does not matter', () => {
    expect(h({ stage: 'qualified', status: 'open' })).toBe(h({ status: 'open', stage: 'qualified' }));
  });

  it('equivalent instants in different offsets hash equal', () => {
    expect(h({ createdFrom: '2025-07-01T00:00:00Z' })).toBe(
      h({ createdFrom: '2025-07-01T02:00:00.000+02:00' }),
    );
  });

  it('workspace id case does not matter', () => {
    expect(h({ stage: 'qualified' }, 'proposal_sent', WS.toUpperCase())).toBe(h({ stage: 'qualified' }));
  });

  it('different targetStage, workspace or filter → different hash', () => {
    const base = h({ stage: 'qualified' });
    expect(h({ stage: 'qualified' }, 'negotiation')).not.toBe(base);
    expect(h({ stage: 'qualified' }, 'proposal_sent', '22222222-2222-4222-8222-000000000001')).not.toBe(base);
    expect(h({ stage: 'qualified', status: 'open' })).not.toBe(base);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
  });
});

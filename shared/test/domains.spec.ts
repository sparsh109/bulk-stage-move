/** Proves: the shared domain rules — fixed stage catalogue, money normalisation without floats. */
import { isStage, moneyToCents, normalizeMoney, STAGES } from '@bulk/shared';

describe('stages', () => {
  it('has 12 ordered stages and validates membership', () => {
    expect(STAGES).toHaveLength(12);
    expect(STAGES[0]).toBe('new_lead');
    expect(isStage('qualified')).toBe(true);
    expect(isStage('nope')).toBe(false);
    expect(isStage(3)).toBe(false);
  });
});

describe('normalizeMoney', () => {
  it.each([
    [100, '100.00'],
    ['100.5', '100.50'],
    ['0007.1', '7.10'],
    [0.1, '0.10'],
    [' 12 ', '12.00'],
  ])('%j → %s', (input, out) => expect(normalizeMoney(input)).toBe(out));

  it.each([[-1], ['1.234'], [1e21], [NaN], ['abc'], [null], [{}]])('rejects %j', (input) =>
    expect(normalizeMoney(input)).toBeNull(),
  );

  it('moneyToCents compares exactly', () => {
    expect(moneyToCents('100.50')).toBe(10050n);
    expect(moneyToCents('9.99') < moneyToCents('10.00')).toBe(true);
  });
});

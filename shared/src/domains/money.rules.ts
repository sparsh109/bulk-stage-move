// Up to 12 integer digits fits numeric(14,2); at most 2 decimals; no sign, no exponent.
export const MONEY_RE = /^\d{1,12}(\.\d{1,2})?$/;

/**
 * Normalise a money value (JSON number or decimal string) to a string with exactly 2 decimals,
 * WITHOUT floating-point arithmetic: 100 → "100.00", "100.5" → "100.50". Returns null if invalid.
 * Numbers go through String(n) and are re-validated, so 1e21 / -5 / NaN are rejected.
 */
export function normalizeMoney(input: unknown): string | null {
  let s: string;
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) return null;
    s = String(input);
  } else if (typeof input === 'string') {
    s = input.trim();
  } else {
    return null;
  }
  if (!MONEY_RE.test(s)) return null;
  const [intPart, frac = ''] = s.split('.');
  return `${intPart.replace(/^0+(?=\d)/, '')}.${frac.padEnd(2, '0')}`;
}

/** Canonical money (exactly 2 decimals) → integer cents, for exact comparisons. */
export const moneyToCents = (canonical: string): bigint => BigInt(canonical.replace('.', ''));

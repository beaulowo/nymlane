export const MAX_QUOTE_BNB = 100_000;

/** Shared by the server and the browser build so both accept the same amounts. */
export function validateAmount(value: unknown): string {
  if (typeof value !== 'string' || !/^\d+(\.\d{1,18})?$/.test(value.trim())) {
    throw new Error('Enter a BNB amount like 1 or 0.5.');
  }
  const n = Number(value);
  if (!(n > 0) || n > MAX_QUOTE_BNB) {
    throw new Error(`Enter an amount above 0 and up to ${MAX_QUOTE_BNB.toLocaleString('en-US')} BNB.`);
  }
  return value.trim();
}

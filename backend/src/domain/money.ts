/**
 * Colombian peso money amounts (RN-10): integer COP between MIN and MAX.
 * The domain never uses floats for money; the database stores `integer`.
 */
export const MIN_COP_AMOUNT = 10_000;
export const MAX_COP_AMOUNT = 20_000_000;

export function isCopAmount(value: number): boolean {
  return Number.isInteger(value) && value >= MIN_COP_AMOUNT && value <= MAX_COP_AMOUNT;
}

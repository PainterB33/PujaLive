import { describe, expect, it } from "vitest";
import { MAX_COP_AMOUNT, MIN_COP_AMOUNT, isCopAmount } from "../../src/domain/money.js";

describe("isCopAmount (RN-10)", () => {
  it("accepts the boundary amounts", () => {
    expect(isCopAmount(MIN_COP_AMOUNT)).toBe(true);
    expect(isCopAmount(MAX_COP_AMOUNT)).toBe(true);
    expect(isCopAmount(50_000)).toBe(true);
  });

  it.each([MIN_COP_AMOUNT - 1, MAX_COP_AMOUNT + 1, 0, -10_000])(
    "rejects %i outside the COP range",
    (value) => {
      expect(isCopAmount(value)).toBe(false);
    },
  );

  it.each([10_000.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects non-integer amount %s",
    (value) => {
      expect(isCopAmount(value)).toBe(false);
    },
  );
});

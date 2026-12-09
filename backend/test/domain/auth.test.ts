import { describe, expect, it } from "vitest";
import {
  aliasBaseFromName,
  normalizeEmail,
  validateRegistrationInput,
} from "../../src/domain/auth.js";

describe("normalizeEmail", () => {
  it("trims and lowercases", () => {
    expect(normalizeEmail("  User@Example.COM ")).toBe("user@example.com");
  });
});

describe("validateRegistrationInput (RF-001)", () => {
  const valid = { name: "Thomas", email: "t@example.com", password: "secret123" };

  it("accepts a valid registration", () => {
    expect(validateRegistrationInput(valid)).toEqual([]);
  });

  it.each([
    [{ name: "", email: "t@example.com", password: "secret123" }, "name"],
    [{ name: "   ", email: "t@example.com", password: "secret123" }, "name"],
    [{ name: "T".repeat(101), email: "t@example.com", password: "secret123" }, "name"],
    [{ name: "Thomas", email: "not-an-email", password: "secret123" }, "email"],
    [{ name: "Thomas", email: "a@b", password: "secret123" }, "email"],
    [{ name: "Thomas", email: "t@example.com", password: "short" }, "password"],
    [{ name: "Thomas", email: "t@example.com", password: "x".repeat(129) }, "password"],
  ])("rejects %j with field %s", (input, field) => {
    const errors = validateRegistrationInput(input);
    expect(errors.map((e) => e.field)).toContain(field);
  });

  it("accepts password boundaries 8 and 128 chars", () => {
    expect(validateRegistrationInput({ ...valid, password: "x".repeat(8) })).toEqual([]);
    expect(validateRegistrationInput({ ...valid, password: "x".repeat(128) })).toEqual([]);
  });
});

describe("aliasBaseFromName (§5.6)", () => {
  it.each([
    ["Thomas", "thomas"],
    ["María José", "maria-jose"],
    ["  Ana   María  ", "ana-maria"],
    ["Üser Ñandú", "user-nandu"],
    ["!!!", "user"],
    ["", "user"],
  ])("maps %j to %j", (name, expected) => {
    expect(aliasBaseFromName(name)).toBe(expected);
  });

  it("caps the base length", () => {
    expect(aliasBaseFromName("a".repeat(100))).toHaveLength(30);
  });
});

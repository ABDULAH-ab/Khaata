import { describe, expect, it } from "vitest";
import { extractionSchema } from "@/lib/agent/extract";

const accepts = (action: object) =>
  extractionSchema.safeParse({ language: "en", actions: [action] }).success;

describe("extractionSchema", () => {
  it("accepts a normal charge", () => {
    expect(accepts({ type: "charge", customer: "Ali", amount: 150.5 })).toBe(true);
  });

  // Regression: an entry without a type used to be saved as a payment.
  it.each([
    ["no type", { customer: "Ali", amount: 150 }],
    ["an unknown type", { type: "refund", customer: "Ali", amount: 150 }],
    ["no amount", { type: "charge", customer: "Ali" }],
    ["a text amount", { type: "charge", customer: "Ali", amount: "150" }],
    ["a zero amount", { type: "charge", customer: "Ali", amount: 0 }],
    ["a negative amount", { type: "payment", customer: "Ali", amount: -5 }],
    ["an absurd amount", { type: "charge", customer: "Ali", amount: 1e9 }],
    ["fractions of a paisa", { type: "charge", customer: "Ali", amount: 1.005 }],
    ["a name without letters", { type: "charge", customer: "!!", amount: 5 }],
    ["no customer", { type: "charge", customer: " ", amount: 5 }],
  ])("rejects an entry with %s", (_, action) => expect(accepts(action)).toBe(false));
});

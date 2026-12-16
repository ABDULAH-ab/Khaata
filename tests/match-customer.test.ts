import { describe, expect, it } from "vitest";
import { matchCustomer } from "@/lib/agent/match-customer";

const customers = [
  { name: "Ali Khan", aliases: ["Ali", "Ali bhai"] },
  { name: "Ali Raza", aliases: ["Ali R", "Raza"] },
  { name: "Sara Bibi", aliases: ["Sara"] },
  { name: "Usman Tariq", aliases: [] },
];

const describeMatch = (spoken: string) => {
  const match = matchCustomer(spoken, customers);
  if (match.status === "found") return match.customer.name;
  const others = match.status === "ambiguous" ? match.candidates : match.suggestions;
  return `${match.status}: ${others.map((c) => c.name).join(", ")}`;
};

describe("matchCustomer", () => {
  it.each([
    ["Ali Khan", "Ali Khan"],
    ["  ali   KHAN ", "Ali Khan"],
    ["Khan", "Ali Khan"],
    ["Khan Ali", "Ali Khan"],
    ["Ali bhai", "Ali Khan"],
    ["Raza", "Ali Raza"],
    ["Raza sahib", "Ali Raza"],
    ["Sara", "Sara Bibi"],
    ["usman", "Usman Tariq"],
  ])("%s is %s", (spoken, expected) => expect(describeMatch(spoken)).toBe(expected));

  it("asks when a first name is shared, even if it is one customer's alias", () => {
    expect(describeMatch("Ali")).toBe("ambiguous: Ali Khan, Ali Raza");
  });

  // Regression: these used to be charged to the wrong person without asking.
  it.each([
    ["Kamran Khan", "unknown: Ali Khan"],
    ["Sara Ahmed", "unknown: Sara Bibi"],
    ["Sarah", "unknown: Sara Bibi"],
    ["Alina", "unknown: "],
    ["Wali", "unknown: "],
    ["Bilal", "unknown: "],
    ["!!", "unknown: "],
  ])("%s is never assumed to be someone else", (spoken, expected) =>
    expect(describeMatch(spoken)).toBe(expected)
  );
});

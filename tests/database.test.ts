import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DraftAction } from "@/lib/types";
import { createTestDatabase, type TestDatabase } from "./helpers/database";

let db: TestDatabase;
beforeAll(async () => void (db = await createTestDatabase()));
afterAll(() => db.close());
beforeEach(() => db.admin.query("truncate customers, transactions, drafts, rate_limits cascade"));

const draft = (actions: Partial<DraftAction>[], replaces: string | null = null) =>
  db.store.createDraft({
    replaces,
    status: "pending",
    rawInput: "test",
    language: "en",
    extraction: { language: "en", actions: [], queries: [], changes_saved: false, clarification: null },
    actions: actions as DraftAction[],
    question: null,
    supersedes: null,
    model: "test",
    latencyMs: 0,
  });

describe("saving", () => {
  // Regression: two +100 charges on 850 used to give 950.
  it("keeps every entry when many are saved at the same moment", async () => {
    const id = await db.addCustomer("Ali", 850);
    const ids = await Promise.all(
      Array.from({ length: 20 }, () => draft([{ type: "charge", customerId: id, amount: 100 }]))
    );
    await Promise.all(ids.map((draftId) => db.store.applyDraft(draftId)));
    expect(await db.balance("Ali")).toBe(2850);
    expect(await db.drift()).toEqual([]);
  });

  it("saves once when the same draft is confirmed repeatedly", async () => {
    const id = await db.addCustomer("Ali");
    const draftId = await draft([{ type: "charge", customerId: id, amount: 100 }]);
    await Promise.all(Array.from({ length: 8 }, () => db.store.applyDraft(draftId)));
    expect(await db.balance("Ali")).toBe(100);
  });

  it("does not deadlock when drafts touch customers in opposite orders", async () => {
    const a = await db.addCustomer("Ali");
    const b = await db.addCustomer("Sara");
    const charge = (customerId: string) => ({ type: "charge" as const, customerId, amount: 1 });
    const ids = await Promise.all(
      Array.from({ length: 20 }, (_, i) => draft(i % 2 ? [charge(a), charge(b)] : [charge(b), charge(a)]))
    );
    await Promise.all(ids.map((draftId) => db.store.applyDraft(draftId)));
    expect([await db.balance("Ali"), await db.balance("Sara")]).toEqual([20, 20]);
  });

  // Regression: a failure halfway used to leave a transaction without a balance.
  it("saves nothing when any entry fails", async () => {
    const id = await db.addCustomer("Ali", 50);
    const draftId = await draft([
      { type: "charge", customerId: id, amount: 100 },
      { type: "charge", customerId: crypto.randomUUID(), amount: 100 },
    ]);
    await expect(db.store.applyDraft(draftId)).rejects.toMatchObject({ code: "CUSTOMER_GONE" });
    expect(await db.balance("Ali")).toBe(50);
    expect(await db.count("transactions")).toBe(1);
  });

  it("refuses to settle a balance that is not the one shown", async () => {
    const id = await db.addCustomer("Ali", 500);
    const draftId = await draft([{ type: "settle", customerId: id, balanceBefore: 500 }]);
    await db.store.applyDraft(await draft([{ type: "charge", customerId: id, amount: 70 }]));
    await expect(db.store.applyDraft(draftId)).rejects.toMatchObject({ code: "BALANCE_CHANGED" });
    expect(await db.balance("Ali")).toBe(570);
  });

  it("refuses cancelled and expired drafts", async () => {
    const id = await db.addCustomer("Ali");
    const entry = { type: "charge" as const, customerId: id, amount: 5 };
    const cancelled = await draft([entry]);
    await db.store.closeDraft(cancelled, "cancelled");
    await expect(db.store.applyDraft(cancelled)).rejects.toMatchObject({ code: "NOT_PENDING" });

    const old = await draft([entry]);
    await db.admin.query("update drafts set created_at = now() - interval '2 hours' where id = $1", [old]);
    await expect(db.store.applyDraft(old)).rejects.toMatchObject({ code: "EXPIRED" });
    expect(await db.balance("Ali")).toBe(0);
  });
});

describe("undo", () => {
  it("restores the balance, keeps the history and works once", async () => {
    const id = await db.addCustomer("Ali", 500);
    const draftId = await draft([
      { type: "charge", customerId: id, amount: 100 },
      { type: "payment", customerId: id, amount: 30 },
    ]);
    await db.store.applyDraft(draftId);
    expect(await db.balance("Ali")).toBe(570);
    await Promise.all([db.store.undoDraft(draftId), db.store.undoDraft(draftId)]);
    expect(await db.balance("Ali")).toBe(500);
    expect(await db.count("transactions")).toBe(5);
    expect(await db.drift()).toEqual([]);
  });

  it("brings back a removed customer with their history", async () => {
    const id = await db.addCustomer("Ali", 500);
    const draftId = await draft([{ type: "delete_customer", customerId: id, balanceBefore: 500 }]);
    await db.store.applyDraft(draftId);
    expect(await db.store.listCustomers()).toEqual([]);
    expect(await db.count("transactions")).toBe(1);
    await db.store.undoDraft(draftId);
    expect(await db.store.listCustomers()).toMatchObject([{ name: "Ali", balance: 500 }]);
  });
});

describe("editing a saved draft", () => {
  const charge = (customerId: string, amount: number) =>
    ({ type: "charge" as const, customerId, amount });

  it("swaps the old entries for the new ones in one step", async () => {
    const sara = await db.addCustomer("Sara", 1200);
    const ali = await db.addCustomer("Ali", 320);
    const first = await draft([charge(sara, 150), { type: "payment", customerId: ali, amount: 50 }]);
    await db.store.applyDraft(first);
    const edit = await draft([charge(sara, 200), { type: "payment", customerId: ali, amount: 50 }], first);
    await db.store.applyDraft(edit);
    expect([await db.balance("Sara"), await db.balance("Ali")]).toEqual([1400, 270]);
    expect(await db.drift()).toEqual([]);
  });

  it("saves nothing if the old entries were undone in the meantime", async () => {
    const sara = await db.addCustomer("Sara", 1200);
    const first = await draft([charge(sara, 150)]);
    await db.store.applyDraft(first);
    const edit = await draft([charge(sara, 200)], first);
    await db.store.undoDraft(first);
    await expect(db.store.applyDraft(edit)).rejects.toMatchObject({ code: "ALREADY_CHANGED" });
    expect(await db.balance("Sara")).toBe(1200);
  });

  it("lets only one of two competing corrections win", async () => {
    const sara = await db.addCustomer("Sara", 1200);
    const first = await draft([charge(sara, 150)]);
    await db.store.applyDraft(first);
    const edits = [await draft([charge(sara, 200)], first), await draft([charge(sara, 300)], first)];
    const results = await Promise.allSettled(edits.map((id) => db.store.applyDraft(id)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect([1400, 1500]).toContain(await db.balance("Sara"));
  });

  it("puts the original back when the correction is undone, any number of times", async () => {
    const sara = await db.addCustomer("Sara", 1200);
    const first = await draft([charge(sara, 150)]);
    await db.store.applyDraft(first);
    for (const amount of [200, 250, 300]) {
      const edit = await draft([charge(sara, amount)], first);
      await db.store.applyDraft(edit);
      expect(await db.balance("Sara")).toBe(1200 + amount);
      await db.store.undoDraft(edit);
      expect(await db.balance("Sara")).toBe(1350);
    }
    await db.store.undoDraft(first);
    expect(await db.balance("Sara")).toBe(1200);
    expect(await db.drift()).toEqual([]);
  });

  it("chains corrections of corrections", async () => {
    const sara = await db.addCustomer("Sara", 1200);
    const first = await draft([charge(sara, 150)]);
    await db.store.applyDraft(first);
    const second = await draft([charge(sara, 200)], first);
    await db.store.applyDraft(second);
    const third = await draft([charge(sara, 250)], second);
    await db.store.applyDraft(third);
    expect(await db.balance("Sara")).toBe(1450);
    await db.store.undoDraft(third);
    expect(await db.balance("Sara")).toBe(1400);
  });

  it("refuses to replace anything but amounts", async () => {
    const sara = await db.addCustomer("Sara", 1200);
    const settled = await draft([{ type: "settle", customerId: sara, balanceBefore: 1200 }]);
    await db.store.applyDraft(settled);
    const edit = await draft([charge(sara, 5)], settled);
    await expect(db.store.applyDraft(edit)).rejects.toMatchObject({ code: "NOT_EDITABLE" });
    expect(await db.balance("Sara")).toBe(0);
  });
});

describe("access", () => {
  // Regression: the public key could read, change and delete everything.
  it("gives the public key nothing", async () => {
    await db.addCustomer("Ali", 500);
    for (const sql of [
      "select * from customers",
      "select * from transactions",
      "select * from drafts",
      "select * from customer_ledger",
      "select * from ledger_drift",
      "insert into customers (name) values ('x')",
      "update customers set balance = 0",
      "delete from transactions",
      "select apply_draft(gen_random_uuid())",
      "select undo_draft(gen_random_uuid())",
      "select undo_draft(gen_random_uuid(), false)",
      "select take_rate_limit('x', 1, 1)",
    ]) {
      await expect(db.anon.query(sql), sql).rejects.toThrow(/permission denied/);
    }
  });

  it("stops even the server from rewriting history", async () => {
    await db.addCustomer("Ali", 500);
    await expect(db.server.query("update transactions set amount = 1")).rejects.toThrow(/permission denied/);
    await expect(db.server.query("delete from transactions")).rejects.toThrow(/permission denied/);
    await expect(db.admin.query("delete from transactions")).rejects.toThrow(/append-only/);
  });
});

describe("owed_since", () => {
  const entry = (id: string, type: string, amount: number, daysAgo: number) =>
    db.admin.query(
      `insert into transactions (customer_id, type, amount, created_at)
       values ($1, $2, $3, now() - make_interval(days => $4))`,
      [id, type, amount, daysAgo]
    );
  const daysOwed = async () => {
    const since = (await db.store.listCustomers())[0].owed_since;
    return since && Math.round((Date.now() - Date.parse(since)) / 86_400_000);
  };

  it("is the oldest charge that payments have not covered", async () => {
    const id = await db.addCustomer("Ali");
    await entry(id, "charge", 100, 40);
    await entry(id, "charge", 200, 20);
    expect(await daysOwed()).toBe(40);
    // Regression: a new purchase used to make an old debt look recent.
    await entry(id, "charge", 50, 0);
    expect(await daysOwed()).toBe(40);
    await entry(id, "payment", 100, 0);
    expect(await daysOwed()).toBe(20);
    await entry(id, "payment", 250, 0);
    expect(await daysOwed()).toBeNull();
  });
});

it("counts rate limits correctly under load", async () => {
  const results = await Promise.all(
    Array.from({ length: 15 }, () => db.store.takeRateLimit("visitor", 10, 3600))
  );
  expect(results.filter(Boolean)).toHaveLength(10);
});

it("builds the seed balances from the seed transactions", async () => {
  const seeded = await createTestDatabase({ seed: true });
  const balances = (await seeded.store.listCustomers()).map((c) => [c.name, c.balance]);
  expect(Object.fromEntries(balances)).toEqual({
    "Ali Khan": 850, "Ali Raza": 320, "Sara Bibi": 1200, "Ahmed Malik": 0,
    "Usman Tariq": 450, "Fatima Noor": 680, "Bilal Chaudhry": 0, "Zainab Akhtar": 275,
  });
  expect(await seeded.drift()).toEqual([]);
  await seeded.close();
});

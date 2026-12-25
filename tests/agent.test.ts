import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { extractionSchema, type ExtractInput } from "@/lib/agent/extract";
import { confirmDraft, runAgent, undoDraft } from "@/lib/agent/graph";
import { AppError } from "@/lib/errors";
import { createTestDatabase, type TestDatabase } from "./helpers/database";

let db: TestDatabase;
beforeAll(async () => void (db = await createTestDatabase()));
afterAll(() => db.close());
beforeEach(async () => {
  await db.admin.query("truncate customers, transactions, drafts cascade");
  await db.addCustomer("Ali Khan", 850, ["Ali"]);
  await db.addCustomer("Ali Raza", 320);
  await db.addCustomer("Sara Bibi", 1200, ["Sara"]);
});

/** Runs the real graph and database, with the model's reply supplied by the test. */
async function say(
  message: string,
  reply: object,
  openDraftId?: string | null,
  lastSavedDraftId?: string | null
) {
  const extract = vi.fn(async (input: ExtractInput) => {
    void input;
    return extractionSchema.parse({ language: "en", ...reply });
  });
  const result = await runAgent(
    { message, openDraftId, lastSavedDraftId },
    { store: db.store, extract }
  );
  return { ...result, extract };
}

const charge = (customer: string, amount: number) => ({ type: "charge", customer, amount });

it("saves nothing until the entries are confirmed", async () => {
  const { draft, response } = await say("Sara took milk 150", {
    actions: [{ ...charge("Sara", 150), description: "milk" }],
  });
  expect(response).toContain("Sara Bibi: add Rs. 150 for milk");
  expect(await db.balance("Sara Bibi")).toBe(1200);

  expect((await confirmDraft(draft!.id, db.store)).response).toBe("Saved. Sara Bibi owes Rs. 1,350.");
  expect(await db.balance("Sara Bibi")).toBe(1350);

  await undoDraft(draft!.id, db.store);
  expect(await db.balance("Sara Bibi")).toBe(1200);
});

// Regression: Sara used to be saved silently and then charged again on a retry.
it("keeps the whole message when one name is unclear", async () => {
  const first = await say("Sara 150, Ali 50", { actions: [charge("Sara", 150), charge("Ali", 50)] });
  expect(first.response).toBe("Which Ali: Ali Khan or Ali Raza?");
  expect(first.draft).toBeNull();
  expect(await db.balance("Sara Bibi")).toBe(1200);

  const second = await say(
    "Raza",
    { actions: [charge("Sara", 150), charge("Ali Raza", 50)] },
    first.openDraftId
  );
  expect(second.extract.mock.calls[0][0].open).toMatchObject({
    question: "Which Ali: Ali Khan or Ali Raza?",
    actions: [{ customer: "Sara" }, { customer: "Ali" }],
  });
  await confirmDraft(second.draft!.id, db.store);
  expect([await db.balance("Sara Bibi"), await db.balance("Ali Raza")]).toEqual([1350, 370]);
  const { rows } = await db.admin.query("select distinct raw_input from transactions where draft_id is not null");
  expect(rows).toEqual([{ raw_input: "Sara 150, Ali 50\nRaza" }]);
});

it("replaces the old draft when the shopkeeper corrects it", async () => {
  const first = await say("Sara 150", { actions: [charge("Sara", 150)] });
  const second = await say("no, 200", { actions: [charge("Sara", 200)] }, first.openDraftId);
  await expect(confirmDraft(first.draft!.id, db.store)).rejects.toMatchObject({ code: "NOT_PENDING" });
  await confirmDraft(second.draft!.id, db.store);
  expect(await db.balance("Sara Bibi")).toBe(1400);
});

it("does not repeat entries confirmed while a correction was being read", async () => {
  const first = await say("Sara 150", { actions: [charge("Sara", 150)] });
  const correction = runAgent(
    { message: "and Ali Khan 10", openDraftId: first.openDraftId },
    {
      store: db.store,
      extract: async () => {
        await confirmDraft(first.draft!.id, db.store);
        return extractionSchema.parse({ language: "en", actions: [charge("Sara", 150), charge("Ali Khan", 10)] });
      },
    }
  );
  await expect(correction).rejects.toMatchObject({ code: "NOT_PENDING" });
  expect(await db.balance("Sara Bibi")).toBe(1350);
});

// Regression: settling after a charge used the balance from before the charge.
it("settles the balance as it stands after earlier entries", async () => {
  const { draft } = await say("Sara took 150 then cleared everything", {
    actions: [charge("Sara", 150), { type: "settle", customer: "Sara" }],
  });
  await confirmDraft(draft!.id, db.store);
  expect(await db.balance("Sara Bibi")).toBe(0);
});

// Regression: 12 or more entries used to crash after saving some of them.
it("handles a long message as one unit", async () => {
  const { draft } = await say("...", { actions: Array.from({ length: 50 }, () => charge("Sara", 1)) });
  await confirmDraft(draft!.id, db.store);
  expect(await db.balance("Sara Bibi")).toBe(1250);
});

describe("correcting saved entries", () => {
  // Regression: on the live site this saved both versions.
  it("replaces what was saved instead of adding to it", async () => {
    const first = await say("Sara took milk 150, Ali Raza ne 50 diye", {
      actions: [{ ...charge("Sara", 150), description: "milk" }, { type: "payment", customer: "Ali Raza", amount: 50 }],
    });
    await confirmDraft(first.draft!.id, db.store);

    const fix = await say(
      "no, Sara was 200",
      {
        changes_saved: true,
        actions: [{ ...charge("Sara Bibi", 200), description: "milk" }, { type: "payment", customer: "Ali Raza", amount: 50 }],
      },
      null,
      first.draft!.id
    );
    expect(fix.extract.mock.calls[0][0].saved).toEqual([
      { type: "charge", customer: "Sara Bibi", amount: 150, description: "milk" },
      { type: "payment", customer: "Ali Raza", amount: 50, description: null },
    ]);
    expect(fix.response).toBe(
      "Please check this change to what was saved:\nRemove: Sara Bibi: add Rs. 150 for milk\nAdd: Sara Bibi: add Rs. 200 for milk"
    );
    // The preview starts from the balance before the old entry.
    expect(fix.draft!.actions[0]).toMatchObject({ balanceBefore: 1200, balanceAfter: 1400 });

    expect((await confirmDraft(fix.draft!.id, db.store)).response).toBe(
      "Saved. Sara Bibi owes Rs. 1,400. Ali Raza owes Rs. 270."
    );
    expect((await undoDraft(fix.draft!.id, db.store)).response).toContain("from before your change are back");
    expect([await db.balance("Sara Bibi"), await db.balance("Ali Raza")]).toEqual([1350, 270]);
  });

  it("can remove a saved entry entirely", async () => {
    const first = await say("Sara 150", { actions: [charge("Sara", 150)] });
    await confirmDraft(first.draft!.id, db.store);
    const fix = await say("remove that", { changes_saved: true, actions: [] }, null, first.draft!.id);
    expect(fix.response).toBe("Please check this change to what was saved:\nRemove: Sara Bibi: add Rs. 150");
    await confirmDraft(fix.draft!.id, db.store);
    expect(await db.balance("Sara Bibi")).toBe(1200);
  });

  it("says so when the correction changes nothing", async () => {
    const first = await say("Sara 150", { actions: [charge("Sara", 150)] });
    await confirmDraft(first.draft!.id, db.store);
    const fix = await say("Sara was 150", { changes_saved: true, actions: [charge("Sara Bibi", 150)] }, null, first.draft!.id);
    expect(fix.response).toBe("That matches what was already saved, so nothing needs to change.");
    expect(fix.draft).toBeNull();
  });

  it("asks for Undo when the saved entries were not amounts", async () => {
    const first = await say("Sara cleared her tab", { actions: [{ type: "settle", customer: "Sara" }] });
    await confirmDraft(first.draft!.id, db.store);
    await expect(
      say("no, only 500", { changes_saved: true, actions: [{ type: "payment", customer: "Sara Bibi", amount: 500 }] }, null, first.draft!.id)
    ).rejects.toMatchObject({ code: "NOT_EDITABLE" });
    expect(await db.balance("Sara Bibi")).toBe(0);
  });

  it("stops offering the edit an hour after saving", async () => {
    const first = await say("Sara 150", { actions: [charge("Sara", 150)] });
    await confirmDraft(first.draft!.id, db.store);
    await db.admin.query("update drafts set resolved_at = now() - interval '2 hours' where id = $1", [first.draft!.id]);
    const later = await say("Usman 10", { actions: [charge("Sara", 10)] }, null, first.draft!.id);
    expect(later.extract.mock.calls[0][0].saved).toBeNull();
  });

  it("treats new entries after a save as new", async () => {
    const first = await say("Sara 150", { actions: [charge("Sara", 150)] });
    await confirmDraft(first.draft!.id, db.store);
    const next = await say("Ali Khan 20", { actions: [charge("Ali Khan", 20)] }, null, first.draft!.id);
    expect(next.draft!.replacedActions).toBeNull();
    await confirmDraft(next.draft!.id, db.store);
    expect([await db.balance("Sara Bibi"), await db.balance("Ali Khan")]).toEqual([1350, 870]);
  });
});

it("creates a customer and their first entry together", async () => {
  const { draft } = await say("add Kamran, he took 90.50", {
    actions: [{ type: "create_customer", customer: "Kamran" }, charge("Kamran", 90.5)],
  });
  await confirmDraft(draft!.id, db.store);
  expect(await db.balance("Kamran")).toBe(90.5);
});

it("asks before treating an unknown name as someone similar", async () => {
  const { response, draft } = await say("Sara Ahmed 100", { actions: [charge("Sara Ahmed", 100)] });
  expect(response).toContain("Did you mean Sara Bibi, or should I add Sara Ahmed as new?");
  expect(draft).toBeNull();
});

it("removes a customer only after confirmation", async () => {
  const { draft, response } = await say("delete Sara", {
    actions: [{ type: "delete_customer", customer: "Sara" }],
  });
  expect(response).toContain("still owing Rs. 1,200");
  expect(await db.store.listCustomers()).toHaveLength(3);
  expect((await confirmDraft(draft!.id, db.store)).response).toBe("Saved. Sara Bibi was removed.");
  expect(await db.store.listCustomers()).toHaveLength(2);
});

it.each([
  ["haan ji", 1350],
  ["cancel", 1200],
])("understands a typed %s without the model", async (word, balance) => {
  const first = await say("Sara 150", { actions: [charge("Sara", 150)] });
  const second = await say(word, {}, first.openDraftId);
  expect(second.extract).not.toHaveBeenCalled();
  expect(await db.balance("Sara Bibi")).toBe(balance);
});

// Regression: people who owe money but bought recently were left out.
it("lists everyone who owes money", async () => {
  const { response } = await say("who owes me?", { queries: [{ type: "debtors" }] });
  expect(response).toContain("3 customers owe you Rs. 2,370");
  const late = await say("who is overdue?", { queries: [{ type: "debtors", min_days: 14 }] });
  expect(late.response).toBe("Nobody has owed you money for 14 days or more.");
});

it("keeps a long list of debtors short", async () => {
  await Promise.all(Array.from({ length: 30 }, (_, i) => db.addCustomer(`Customer ${i}`, 10)));
  const { response } = await say("who owes me?", { queries: [{ type: "debtors" }] });
  expect(response).toContain("33 customers owe you Rs. 2,670");
  expect(response).toContain("and 13 more.");
});

it("asks which customer before showing a history", async () => {
  const { response } = await say("Ali's entries", { queries: [{ type: "history", customer: "Ali" }] });
  expect(response).toBe("Which Ali: Ali Khan or Ali Raza?");
});

it("keeps a draft waiting while a question is answered", async () => {
  const first = await say("Sara 150", { actions: [charge("Sara", 150)] });
  const second = await say(
    "how much does Ali Raza owe?",
    { queries: [{ type: "balance", customer: "Ali Raza" }] },
    first.openDraftId
  );
  expect(second.response).toContain("Ali Raza owes Rs. 320.");
  expect(second.draft?.id).toBe(first.draft!.id);
});

// Regression: an outage used to be reported as "customer not found".
it("reports a database failure as a failure", async () => {
  const broken = {
    ...db.store,
    listCustomers: async () => {
      throw new AppError("DATABASE_UNAVAILABLE");
    },
  };
  await expect(
    runAgent(
      { message: "Sara 150" },
      { store: broken, extract: async () => extractionSchema.parse({ language: "en", actions: [charge("Sara", 150)] }) }
    )
  ).rejects.toMatchObject({ code: "DATABASE_UNAVAILABLE", status: 503 });
});

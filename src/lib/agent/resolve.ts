import type { Customer, DraftAction, Language } from "@/lib/types";
import type { ExtractedAction } from "./extract";
import { matchCustomer, normalizeName } from "./match-customer";
import { replies } from "./replies";

export type Resolution =
  | { status: "ready"; actions: DraftAction[] }
  | { status: "question"; question: string };

interface Account {
  id?: string;
  ref?: string;
  name: string;
  aliases: string[];
  balance: number;
}

const toPaisa = (rupees: number) => Math.round(rupees * 100);

/**
 * Ties each extracted entry to one real customer and previews the balances, in
 * order, so "took 150 then cleared it" works. If any entry is unclear, nothing
 * is ready: the shopkeeper is asked first and the whole message is kept.
 */
export function resolveActions(
  extracted: ExtractedAction[],
  customers: Customer[],
  language: Language
): Resolution {
  const say = replies(language);
  const accounts: Account[] = customers.map(({ id, name, aliases, balance }) => ({
    id,
    name,
    aliases: aliases ?? [],
    balance,
  }));
  const questions = new Set<string>();
  const actions: DraftAction[] = [];

  for (const entry of extracted) {
    if (entry.type === "create_customer") {
      const wanted = normalizeName(entry.customer);
      const existing = accounts.find((a) => normalizeName(a.name) === wanted);
      if (existing) {
        questions.add(say.alreadyExists(existing.name));
        continue;
      }
      const account: Account = {
        ref: `new-${actions.length}`,
        name: entry.customer.replace(/\s+/g, " "),
        aliases: [],
        balance: 0,
      };
      accounts.push(account);
      actions.push({
        type: entry.type,
        customerName: account.name,
        customerRef: account.ref,
        amount: null,
        description: null,
        balanceBefore: 0,
        balanceAfter: 0,
      });
      continue;
    }

    const match = matchCustomer(entry.customer, accounts);
    if (match.status === "ambiguous") {
      questions.add(say.whichCustomer(entry.customer, match.candidates.map((c) => c.name)));
      continue;
    }
    if (match.status === "unknown") {
      questions.add(say.unknownCustomer(entry.customer, match.suggestions.map((c) => c.name)));
      continue;
    }

    const account = match.customer;
    const before = toPaisa(account.balance);
    let after = before;
    let amount: number | null = null;
    let description: string | null = null;

    if (entry.type === "charge" || entry.type === "payment") {
      amount = entry.amount;
      description = entry.description;
      after += entry.type === "charge" ? toPaisa(amount) : -toPaisa(amount);
    } else if (entry.type === "settle") {
      amount = Math.abs(before) / 100;
      description = "Balance cleared";
      after = 0;
    } else {
      accounts.splice(accounts.indexOf(account), 1);
    }

    account.balance = after / 100;
    actions.push({
      type: entry.type,
      customerName: account.name,
      customerId: account.id,
      customerRef: account.ref,
      amount,
      description,
      balanceBefore: before / 100,
      balanceAfter: after / 100,
    });
  }

  return questions.size > 0
    ? { status: "question", question: [...questions].join(" ") }
    : { status: "ready", actions };
}

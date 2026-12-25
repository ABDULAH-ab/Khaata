import type { Customer, DraftAction, Language, Transaction } from "@/lib/types";
import { daysOwed } from "@/lib/overdue";

// Replies are templates, not model output, so a stated balance is always the
// real one and no second model call is needed.

export const rupees = (amount: number) =>
  `Rs. ${Math.abs(amount).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

const MAX_DEBTORS_SHOWN = 20;

const list = (names: string[], word: string) =>
  names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} ${word} ${names[names.length - 1]}`;

function english() {
  const standing = (name: string, balance: number) =>
    balance > 0
      ? `${name} owes ${rupees(balance)}.`
      : balance < 0
        ? `${name} has ${rupees(balance)} in advance credit.`
        : `${name}'s tab is settled.`;

  const entry = (a: DraftAction) => {
    const item = a.description ? ` for ${a.description}` : "";
    switch (a.type) {
      case "charge":
        return `${a.customerName}: add ${rupees(a.amount!)}${item}`;
      case "payment":
        return `${a.customerName}: received ${rupees(a.amount!)}${item}`;
      case "settle":
        return a.balanceBefore === 0
          ? `${a.customerName}: already settled, no change`
          : `${a.customerName}: clear ${rupees(a.balanceBefore)} to zero`;
      case "create_customer":
        return `${a.customerName}: new customer`;
      case "delete_customer":
        return a.balanceBefore > 0
          ? `${a.customerName}: remove from the ledger, still owing ${rupees(a.balanceBefore)}`
          : `${a.customerName}: remove from the ledger`;
    }
  };

  return {
    standing,
    entry,
    confirm: (actions: DraftAction[]) =>
      `Please check before I save:\n${actions.map(entry).join("\n")}`,
    confirmChange: (removed: DraftAction[], added: DraftAction[]) =>
      [
        "Please check this change to what was saved:",
        ...removed.map((a) => `Remove: ${entry(a)}`),
        ...added.map((a) => `Add: ${entry(a)}`),
      ].join("\n"),
    noChange: "That matches what was already saved, so nothing needs to change.",
    undoneChange: "Undone. The entries from before your change are back.",
    saved: (final: { name: string; balance: number | null }[]) =>
      `Saved. ${final
        .map((f) => (f.balance === null ? `${f.name} was removed.` : standing(f.name, f.balance)))
        .join(" ")}`,
    cancelled: "Cancelled. Nothing was saved.",
    undone: "Undone. Those entries no longer count.",
    whichCustomer: (spoken: string, names: string[]) =>
      `Which ${spoken}: ${list(names, "or")}?`,
    unknownCustomer: (spoken: string, names: string[]) =>
      names.length > 0
        ? `I don't have a customer called ${spoken}. Did you mean ${list(names, "or")}, or should I add ${spoken} as new?`
        : `I don't have a customer called ${spoken}. Should I add them as new?`,
    alreadyExists: (name: string) =>
      `${name} is already a customer. Did you mean them, or someone with a different name?`,
    balance: (c: Customer) => {
      const days = daysOwed(c);
      return standing(c.name, c.balance) + (days > 0 ? ` Oldest unpaid item: ${days} days.` : "");
    },
    history: (c: Customer, transactions: Transaction[]) =>
      transactions.length === 0
        ? `${c.name} has no entries yet.`
        : `${standing(c.name, c.balance)} Latest entries:\n${transactions
            .map(
              (t) =>
                `${t.created_at.slice(0, 10)}: ${t.type === "charge" ? "took" : "paid"} ${rupees(t.amount)}${t.description ? ` (${t.description})` : ""}`
            )
            .join("\n")}`,
    debtors: (customers: Customer[], minDays: number) => {
      const period = minDays > 0 ? ` for ${minDays} days or more` : "";
      if (customers.length === 0) return `Nobody has owed you money${period}.`;
      const total = customers.reduce((sum, c) => sum + c.balance, 0);
      return `${customers.length} ${customers.length === 1 ? "customer owes" : "customers owe"} you ${rupees(total)}${period}:\n${customers
        .slice(0, MAX_DEBTORS_SHOWN)
        .map((c) => `${c.name}: ${rupees(c.balance)}, ${daysOwed(c)} days`)
        .join("\n")}${customers.length > MAX_DEBTORS_SHOWN ? `\nand ${customers.length - MAX_DEBTORS_SHOWN} more.` : ""}`;
    },
    help: "Tell me things like \"Ali took milk 150\", \"Sara paid 200\" or \"who owes me money?\"",
  };
}

type Replies = ReturnType<typeof english>;

function romanUrdu(): Replies {
  const standing = (name: string, balance: number) =>
    balance > 0
      ? `${name} ke zimme ${rupees(balance)} hain.`
      : balance < 0
        ? `${name} ke ${rupees(balance)} advance jama hain.`
        : `${name} ka hisaab barabar hai.`;

  const entry = (a: DraftAction) => {
    const item = a.description ? ` (${a.description})` : "";
    switch (a.type) {
      case "charge":
        return `${a.customerName}: ${rupees(a.amount!)} udhaar${item}`;
      case "payment":
        return `${a.customerName}: ${rupees(a.amount!)} wasool${item}`;
      case "settle":
        return a.balanceBefore === 0
          ? `${a.customerName}: hisaab pehle se barabar hai`
          : `${a.customerName}: ${rupees(a.balanceBefore)} clear kar ke hisaab zero`;
      case "create_customer":
        return `${a.customerName}: naya customer`;
      case "delete_customer":
        return a.balanceBefore > 0
          ? `${a.customerName}: khate se hatana, abhi ${rupees(a.balanceBefore)} baqi hain`
          : `${a.customerName}: khate se hatana`;
    }
  };

  return {
    standing,
    entry,
    confirm: (actions) =>
      `Save karne se pehle check kar lein:\n${actions.map(entry).join("\n")}`,
    saved: (final) =>
      `Save ho gaya. ${final
        .map((f) =>
          f.balance === null ? `${f.name} ko hata diya gaya.` : standing(f.name, f.balance)
        )
        .join(" ")}`,
    confirmChange: (removed, added) =>
      [
        "Save shuda entries mein yeh tabdeeli check kar lein:",
        ...removed.map((a) => `Hatana: ${entry(a)}`),
        ...added.map((a) => `Daalna: ${entry(a)}`),
      ].join("\n"),
    noChange: "Yeh pehle hi save hai, kuch badalne ki zaroorat nahi.",
    undoneChange: "Wapas kar diya. Tabdeeli se pehle wali entries wapas aa gayi hain.",
    cancelled: "Cancel kar diya. Kuch save nahi hua.",
    undone: "Wapas kar diya. Wo entries ab hisaab mein nahi hain.",
    whichCustomer: (spoken, names) => `Kaun sa ${spoken}: ${list(names, "ya")}?`,
    unknownCustomer: (spoken, names) =>
      names.length > 0
        ? `${spoken} naam ka customer nahi mila. Kya aap ka matlab ${list(names, "ya")} hai, ya ${spoken} ko naya customer banaoon?`
        : `${spoken} naam ka customer nahi mila. Kya naya customer banaoon?`,
    alreadyExists: (name) =>
      `${name} pehle se customer hai. Kya yehi hai, ya kisi aur naam se banana hai?`,
    balance: (c) => {
      const days = daysOwed(c);
      return standing(c.name, c.balance) + (days > 0 ? ` Sab se purana udhaar ${days} din ka hai.` : "");
    },
    history: (c, transactions) =>
      transactions.length === 0
        ? `${c.name} ki abhi koi entry nahi hai.`
        : `${standing(c.name, c.balance)} Aakhri entries:\n${transactions
            .map(
              (t) =>
                `${t.created_at.slice(0, 10)}: ${rupees(t.amount)} ${t.type === "charge" ? "udhaar" : "wasool"}${t.description ? ` (${t.description})` : ""}`
            )
            .join("\n")}`,
    debtors: (customers, minDays) => {
      const period = minDays > 0 ? ` ${minDays} din ya zyada se` : "";
      if (customers.length === 0) return `Kisi par${period} udhaar nahi hai.`;
      const total = customers.reduce((sum, c) => sum + c.balance, 0);
      return `${customers.length} customers par${period} kul ${rupees(total)} udhaar hai:\n${customers
        .slice(0, MAX_DEBTORS_SHOWN)
        .map((c) => `${c.name}: ${rupees(c.balance)}, ${daysOwed(c)} din`)
        .join("\n")}${customers.length > MAX_DEBTORS_SHOWN ? `\naur ${customers.length - MAX_DEBTORS_SHOWN} mazeed.` : ""}`;
    },
    help: "Aap keh sakte hain: \"Ali ne 150 ka doodh liya\", \"Sara ne 200 diye\" ya \"kis kis par udhaar hai?\"",
  };
}

const REPLIES: Record<Language, Replies> = { en: english(), ur: romanUrdu() };

export const replies = (language: Language): Replies => REPLIES[language];

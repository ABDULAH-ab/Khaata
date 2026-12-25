/** A row of the customer_ledger view. Positive balance = customer owes the shop. */
export interface Customer {
  id: string;
  name: string;
  aliases: string[];
  balance: number;
  created_at: string;
  last_transaction_at: string | null;
  /** Date of the oldest charge not yet paid off; null when nothing is owed. */
  owed_since: string | null;
}

export interface Transaction {
  id: string;
  type: "charge" | "payment";
  amount: number;
  description: string | null;
  created_at: string;
}

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export type Language = "en" | "ur";

export type ActionType =
  | "charge"
  | "payment"
  | "settle"
  | "create_customer"
  | "delete_customer";

/** One ledger change, tied to a real customer, with its effect worked out. */
export interface DraftAction {
  type: ActionType;
  customerName: string;
  /** Set for existing customers. */
  customerId?: string;
  /** Set for customers created in the same draft, who have no id yet. */
  customerRef?: string;
  amount: number | null;
  description: string | null;
  balanceBefore: number;
  balanceAfter: number;
}

export type DraftStatus =
  | "needs_input"
  | "pending"
  | "applied"
  | "cancelled"
  | "superseded"
  | "undone";

export interface ChatResult {
  response: string;
  /** Entries waiting for confirmation. Nothing is saved until then. */
  draft: {
    id: string;
    actions: DraftAction[];
    /** Set when this draft corrects saved entries: what it will replace. */
    replacedActions: DraftAction[] | null;
  } | null;
  /** Send back with the next message, so answers and corrections have context. */
  openDraftId: string | null;
  /** Set when the message itself confirmed a draft ("yes"), so it can be undone. */
  savedDraftId: string | null;
}

export interface DraftResult {
  response: string;
  status: DraftStatus;
}

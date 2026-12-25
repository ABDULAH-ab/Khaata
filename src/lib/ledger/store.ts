import type { Extraction } from "@/lib/agent/extract";
import type {
  Customer,
  DraftAction,
  DraftStatus,
  Language,
  Transaction,
} from "@/lib/types";

export interface Draft {
  id: string;
  status: DraftStatus;
  rawInput: string;
  language: Language;
  extraction: Extraction;
  actions: DraftAction[];
  question: string | null;
  /** The saved draft this one corrects. */
  replaces: string | null;
  resolvedAt: string | null;
}

export interface NewDraft extends Omit<Draft, "id" | "status" | "resolvedAt"> {
  status: "needs_input" | "pending";
  supersedes: string | null;
  model: string;
  latencyMs: number;
}

/**
 * Everything the app needs from the database. The agent depends on this rather
 * than on Supabase, so tests can run it against a plain Postgres.
 * Every method throws an AppError on failure; none returns "empty" instead.
 */
export interface LedgerStore {
  listCustomers(): Promise<Customer[]>;
  /** Newest first, without undone entries. */
  recentTransactions(customerId: string, limit: number): Promise<Transaction[]>;
  createDraft(draft: NewDraft): Promise<string>;
  getDraft(id: string): Promise<Draft | null>;
  /** Closes a draft that has not been applied. Does nothing if it has. */
  closeDraft(id: string, status: "cancelled" | "superseded"): Promise<boolean>;
  applyDraft(id: string): Promise<void>;
  undoDraft(id: string): Promise<void>;
  takeRateLimit(key: string, limit: number, windowSeconds: number): Promise<boolean>;
}

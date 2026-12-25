import { createClient } from "@supabase/supabase-js";
import { AppError, fromDatabase } from "@/lib/errors";
import type { Customer } from "@/lib/types";
import type { LedgerStore } from "./store";

const PAGE_SIZE = 1000; // Supabase returns at most this many rows per request

/** Server only: the secret key bypasses row level security. */
function createServerClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) {
    throw new Error("Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SECRET_KEY");
  }
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export function createSupabaseStore(): LedgerStore {
  const db = createServerClient();

  return {
    async listCustomers() {
      const customers: Customer[] = [];
      for (;;) {
        const { data, error } = await db
          .from("customer_ledger")
          .select("*")
          .order("balance", { ascending: false })
          .order("id")
          .range(customers.length, customers.length + PAGE_SIZE - 1);
        if (error) throw fromDatabase(error);
        customers.push(...data);
        if (data.length < PAGE_SIZE) return customers;
      }
    },

    async recentTransactions(customerId, limit) {
      // Over-fetch, then drop undone pairs.
      const { data, error } = await db
        .from("transactions")
        .select("id, type, amount, description, created_at, reverses")
        .eq("customer_id", customerId)
        .order("created_at", { ascending: false })
        .limit(limit * 5);
      if (error) throw fromDatabase(error);
      const undone = new Set(data.map((t) => t.reverses).filter(Boolean));
      return data.filter((t) => !t.reverses && !undone.has(t.id)).slice(0, limit);
    },

    async createDraft(draft) {
      const { data, error } = await db
        .from("drafts")
        .insert({
          status: draft.status,
          raw_input: draft.rawInput,
          language: draft.language,
          extraction: draft.extraction,
          actions: draft.actions,
          question: draft.question,
          supersedes: draft.supersedes,
          replaces: draft.replaces,
          model: draft.model,
          latency_ms: draft.latencyMs,
        })
        .select("id")
        .single();
      if (error) throw fromDatabase(error);
      return data.id;
    },

    async getDraft(id) {
      const { data, error } = await db
        .from("drafts")
        .select("id, status, rawInput:raw_input, language, extraction, actions, question, replaces, resolvedAt:resolved_at")
        .eq("id", id)
        .maybeSingle();
      if (error) throw fromDatabase(error);
      return data;
    },

    async closeDraft(id, status) {
      const { data, error } = await db
        .from("drafts")
        .update({ status, resolved_at: new Date().toISOString() })
        .eq("id", id)
        .in("status", ["pending", "needs_input"])
        .select("id");
      if (error) throw fromDatabase(error);
      return data.length > 0;
    },

    async applyDraft(id) {
      const { error } = await db.rpc("apply_draft", { p_draft_id: id });
      if (error) throw fromDatabase(error);
    },

    async undoDraft(id) {
      const { error } = await db.rpc("undo_draft", { p_draft_id: id });
      if (error) throw fromDatabase(error);
    },

    async takeRateLimit(key, limit, windowSeconds) {
      const { data, error } = await db.rpc("take_rate_limit", {
        p_key: key,
        p_limit: limit,
        p_window_seconds: windowSeconds,
      });
      if (error) throw new AppError("DATABASE_UNAVAILABLE", { cause: error });
      return data === true;
    },
  };
}

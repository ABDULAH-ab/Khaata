import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import { AppError } from "@/lib/errors";
import type { Draft, LedgerStore } from "@/lib/ledger/store";
import { daysOwed } from "@/lib/overdue";
import type {
  ChatMessage,
  ChatResult,
  Customer,
  DraftAction,
  DraftResult,
} from "@/lib/types";
import {
  getModelName,
  type ExtractedAction,
  type Extraction,
  type Extractor,
} from "./extract";
import { matchCustomer } from "./match-customer";
import { replies } from "./replies";
import { resolveActions } from "./resolve";

// START → extract ─┬→ answer ─┬→ prepare → END
//                  └──────────┴→ END
//
// extract  the only model call: message → validated entries and questions
// answer   reads the ledger and replies to questions
// prepare  matches names and stores the entries for confirmation
//
// Nothing here changes a balance. That happens in confirmDraft, after the
// shopkeeper has seen exactly what will be saved.

/** How long after saving a correction can still replace the saved entries. */
const EDIT_WINDOW_MS = 60 * 60 * 1000;

const AgentState = Annotation.Root({
  message: Annotation<string>,
  history: Annotation<ChatMessage[]>,
  openDraft: Annotation<Draft | null>,
  /** The last saved draft, when the message may correct it. */
  savedDraft: Annotation<Draft | null>,
  extraction: Annotation<Extraction>,
  latencyMs: Annotation<number>,
  customers: Annotation<Customer[]>,
  replies: Annotation<string[]>({
    reducer: (all, more) => [...all, ...more],
    default: () => [],
  }),
  draft: Annotation<ChatResult["draft"]>,
  openDraftId: Annotation<string | null>,
});

type State = typeof AgentState.State;

export interface AgentDeps {
  store: LedgerStore;
  extract: Extractor;
}

/** Only amounts given or paid can be corrected: undo handles everything else. */
const isEditable = (draft: Draft) =>
  draft.actions.every((a) => a.type === "charge" || a.type === "payment");

/** Saved entries in the shape the model returns, with full customer names. */
const asExtracted = (actions: DraftAction[]): ExtractedAction[] =>
  actions.map((a) =>
    a.type === "charge" || a.type === "payment"
      ? { type: a.type, customer: a.customerName, amount: a.amount!, description: a.description }
      : { type: a.type as "settle", customer: a.customerName }
  );

/** Balances as they would be if the saved draft had never been applied. */
function withoutDraft(customers: Customer[], draft: Draft): Customer[] {
  const effect = new Map<string, number>();
  for (const a of draft.actions) {
    const signed = a.type === "charge" ? a.amount! : -a.amount!;
    effect.set(a.customerId!, (effect.get(a.customerId!) ?? 0) + Math.round(signed * 100));
  }
  return customers.map((c) =>
    effect.has(c.id)
      ? { ...c, balance: (Math.round(c.balance * 100) - effect.get(c.id)!) / 100 }
      : c
  );
}

/** Entries in `a` that are not in `b`, comparing what the shopkeeper sees. */
function missingFrom(a: DraftAction[], b: DraftAction[], entry: (x: DraftAction) => string) {
  const remaining = b.map(entry);
  return a.filter((x) => {
    const i = remaining.indexOf(entry(x));
    if (i === -1) return true;
    remaining.splice(i, 1);
    return false;
  });
}

function buildGraph({ store, extract }: AgentDeps) {
  async function extractNode(state: State): Promise<Partial<State>> {
    const startedAt = Date.now();
    const open = state.openDraft;
    const extraction = await extract({
      message: state.message,
      history: state.history,
      open: open && { actions: open.extraction.actions, question: open.question },
      saved: state.savedDraft && asExtracted(state.savedDraft.actions),
    });
    const latencyMs = Date.now() - startedAt;

    const hasEntries = extraction.actions.length > 0 || extraction.changes_saved;
    const hasWork = hasEntries || extraction.queries.length > 0;
    return {
      extraction,
      latencyMs,
      customers: hasWork ? await store.listCustomers() : [],
      // With entries present, the prepare node asks this question instead.
      replies: hasEntries
        ? []
        : extraction.clarification
          ? [extraction.clarification]
          : hasWork
            ? []
            : [replies(extraction.language).help],
    };
  }

  async function answerNode(state: State): Promise<Partial<State>> {
    const say = replies(state.extraction.language);
    const answers = state.extraction.queries.map(async (query) => {
      if (query.type === "debtors") {
        const debtors = state.customers.filter(
          (c) => c.balance > 0 && daysOwed(c) >= query.min_days
        );
        return say.debtors(debtors, query.min_days);
      }
      const match = matchCustomer(query.customer, state.customers);
      if (match.status === "ambiguous") {
        return query.type === "balance"
          ? match.candidates.map(say.balance).join("\n") // reading is safe: show all
          : say.whichCustomer(query.customer, match.candidates.map((c) => c.name));
      }
      if (match.status === "unknown") {
        return say.unknownCustomer(query.customer, match.suggestions.map((c) => c.name));
      }
      return query.type === "balance"
        ? say.balance(match.customer)
        : say.history(match.customer, await store.recentTransactions(match.customer.id, 5));
    });
    return { replies: await Promise.all(answers) };
  }

  async function prepareNode(state: State): Promise<Partial<State>> {
    const { extraction, openDraft, savedDraft } = state;
    const say = replies(extraction.language);

    // A correction replaces the saved draft; a follow-up keeps what its draft replaced.
    const replacedId =
      extraction.changes_saved && savedDraft ? savedDraft.id : (openDraft?.replaces ?? null);
    const replaced =
      replacedId === savedDraft?.id ? savedDraft : replacedId ? await store.getDraft(replacedId) : null;

    if (!replaced && extraction.actions.length === 0) {
      return { replies: [say.help], openDraftId: openDraft?.id ?? null };
    }
    if (replaced && !isEditable(replaced)) {
      throw new AppError("NOT_EDITABLE");
    }

    const customers = replaced ? withoutDraft(state.customers, replaced) : state.customers;
    const resolution = resolveActions(extraction.actions, customers, extraction.language);
    const questions = [
      resolution.status === "question" ? resolution.question : null,
      extraction.clarification,
    ].filter((q) => q !== null);
    const question = questions.length > 0 ? questions.join(" ") : null;
    const actions = resolution.status === "ready" ? resolution.actions : [];

    const removed = replaced ? missingFrom(replaced.actions, actions, say.entry) : [];
    const added = replaced ? missingFrom(actions, replaced.actions, say.entry) : actions;
    if (!question && replaced && removed.length === 0 && added.length === 0) {
      if (openDraft) await store.closeDraft(openDraft.id, "cancelled");
      return { replies: [say.noChange], openDraftId: null };
    }

    // Close the old draft first. If it was confirmed while the model was
    // thinking, stop: the new draft repeats its entries and would save them twice.
    if (openDraft && !(await store.closeDraft(openDraft.id, "superseded"))) {
      throw new AppError("NOT_PENDING");
    }
    const id = await store.createDraft({
      status: question ? "needs_input" : "pending",
      // "Raza" alone explains nothing later; keep the message it answered too.
      rawInput: openDraft ? `${openDraft.rawInput}\n${state.message}` : state.message,
      language: extraction.language,
      extraction,
      actions: question ? [] : actions,
      question,
      supersedes: openDraft?.id ?? null,
      replaces: replaced?.id ?? null,
      model: getModelName(),
      latencyMs: state.latencyMs,
    });

    return {
      replies: [
        question ?? (replaced ? say.confirmChange(removed, added) : say.confirm(actions)),
      ],
      draft: question ? null : { id, actions, replacedActions: replaced?.actions ?? null },
      openDraftId: id,
    };
  }

  const toPrepareOrEnd = (state: State) =>
    state.extraction.actions.length > 0 || state.extraction.changes_saved ? "prepare" : END;

  return new StateGraph(AgentState)
    .addNode("extract", extractNode)
    .addNode("answer", answerNode)
    .addNode("prepare", prepareNode)
    .addEdge(START, "extract")
    .addConditionalEdges(
      "extract",
      (state) => (state.extraction.queries.length > 0 ? "answer" : toPrepareOrEnd(state)),
      ["answer", "prepare", END]
    )
    .addConditionalEdges("answer", toPrepareOrEnd, ["prepare", END])
    .addEdge("prepare", END)
    .compile();
}

const YES = /^(yes|y|yep|ok|okay|confirm|save|haan|han|haan ji|ji|ji haan|jee|theek hai|thik hai|kar do|krdo|جی|ہاں)[.! ]*$/i;
const NO = /^(no|n|nope|cancel|nahi|nahin|rehne do|chor do|نہیں)[.! ]*$/i;

export interface RunAgentInput {
  message: string;
  history?: ChatMessage[];
  openDraftId?: string | null;
  /** The draft saved most recently in this chat, which the message may correct. */
  lastSavedDraftId?: string | null;
}

export async function runAgent(
  { message, history = [], openDraftId = null, lastSavedDraftId = null }: RunAgentInput,
  deps: AgentDeps
): Promise<ChatResult> {
  const found = openDraftId ? await deps.store.getDraft(openDraftId) : null;
  const openDraft =
    found && (found.status === "pending" || found.status === "needs_input") ? found : null;

  // A typed "yes" or "no" does not need a model.
  if (openDraft?.status === "pending" && (YES.test(message) || NO.test(message))) {
    const act = YES.test(message) ? confirmDraft : cancelDraft;
    const { response } = await act(openDraft.id, deps.store);
    return {
      response,
      draft: null,
      openDraftId: null,
      savedDraftId: YES.test(message) ? openDraft.id : null,
    };
  }

  // Entries still waiting take priority; otherwise offer the last save for correction.
  const saved = !openDraft && lastSavedDraftId ? await deps.store.getDraft(lastSavedDraftId) : null;
  const savedDraft =
    saved?.status === "applied" &&
    saved.resolvedAt &&
    Date.now() - Date.parse(saved.resolvedAt) < EDIT_WINDOW_MS
      ? saved
      : null;

  const result = await buildGraph(deps).invoke({
    message,
    history,
    openDraft,
    savedDraft,
    replies: [],
    draft: null,
    // A side question leaves the open entries waiting.
    openDraftId: openDraft?.id ?? null,
  });

  let draft = result.draft;
  if (!draft && result.openDraftId === openDraft?.id && openDraft?.status === "pending") {
    const replaced = openDraft.replaces ? await deps.store.getDraft(openDraft.replaces) : null;
    draft = {
      id: openDraft.id,
      actions: openDraft.actions,
      replacedActions: replaced?.actions ?? null,
    };
  }

  return {
    response: result.replies.join("\n\n"),
    draft,
    openDraftId: result.openDraftId,
    savedDraftId: null,
  };
}

async function requireDraft(id: string, store: LedgerStore): Promise<Draft> {
  const draft = await store.getDraft(id);
  if (!draft) throw new AppError("NOT_FOUND");
  return draft;
}

/** Saves every entry in the draft, or none. Safe to call twice. */
export async function confirmDraft(id: string, store: LedgerStore): Promise<DraftResult> {
  const draft = await requireDraft(id, store);
  await store.applyDraft(id);
  const replaced = draft.replaces ? await requireDraft(draft.replaces, store) : null;

  // Report real balances: someone else may have added entries in the meantime.
  const current = new Map((await store.listCustomers()).map((c) => [c.name, c.balance]));
  const names = [
    ...new Set([...(replaced?.actions ?? []), ...draft.actions].map((a) => a.customerName)),
  ];
  const final = names.map((name) => ({ name, balance: current.get(name) ?? null }));
  return { response: replies(draft.language).saved(final), status: "applied" };
}

export async function cancelDraft(id: string, store: LedgerStore): Promise<DraftResult> {
  const draft = await requireDraft(id, store);
  const closed = await store.closeDraft(id, "cancelled");
  if (!closed && draft.status !== "cancelled") throw new AppError("NOT_PENDING");
  return { response: replies(draft.language).cancelled, status: "cancelled" };
}

/** Adds reversing entries, so the history still shows what happened. */
export async function undoDraft(id: string, store: LedgerStore): Promise<DraftResult> {
  const draft = await requireDraft(id, store);
  await store.undoDraft(id);
  const say = replies(draft.language);
  return { response: draft.replaces ? say.undoneChange : say.undone, status: "undone" };
}

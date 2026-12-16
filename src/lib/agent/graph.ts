import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import { AppError } from "@/lib/errors";
import type { Draft, LedgerStore } from "@/lib/ledger/store";
import { daysOwed } from "@/lib/overdue";
import type { ChatMessage, ChatResult, Customer, DraftResult } from "@/lib/types";
import { getModelName, type Extraction, type Extractor } from "./extract";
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

const AgentState = Annotation.Root({
  message: Annotation<string>,
  history: Annotation<ChatMessage[]>,
  openDraft: Annotation<Draft | null>,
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

function buildGraph({ store, extract }: AgentDeps) {
  async function extractNode(state: State): Promise<Partial<State>> {
    const startedAt = Date.now();
    const open = state.openDraft;
    const extraction = await extract({
      message: state.message,
      history: state.history,
      open: open && { actions: open.extraction.actions, question: open.question },
    });
    const latencyMs = Date.now() - startedAt;

    const hasWork = extraction.actions.length > 0 || extraction.queries.length > 0;
    return {
      extraction,
      latencyMs,
      customers: hasWork ? await store.listCustomers() : [],
      // With entries present, the prepare node asks this question instead.
      replies:
        extraction.actions.length > 0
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
    const { extraction, openDraft } = state;
    const resolution = resolveActions(extraction.actions, state.customers, extraction.language);
    const questions = [
      resolution.status === "question" ? resolution.question : null,
      extraction.clarification,
    ].filter((q) => q !== null);
    const question = questions.length > 0 ? questions.join(" ") : null;
    const actions = resolution.status === "ready" ? resolution.actions : [];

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
      model: getModelName(),
      latencyMs: state.latencyMs,
    });

    return {
      replies: [question ?? replies(extraction.language).confirm(actions)],
      draft: question ? null : { id, actions },
      openDraftId: id,
    };
  }

  const toDraftOrEnd = (state: State) => (state.extraction.actions.length > 0 ? "prepare" : END);

  return new StateGraph(AgentState)
    .addNode("extract", extractNode)
    .addNode("answer", answerNode)
    .addNode("prepare", prepareNode)
    .addEdge(START, "extract")
    .addConditionalEdges(
      "extract",
      (state) => (state.extraction.queries.length > 0 ? "answer" : toDraftOrEnd(state)),
      ["answer", "prepare", END]
    )
    .addConditionalEdges("answer", toDraftOrEnd, ["prepare", END])
    .addEdge("prepare", END)
    .compile();
}

const YES = /^(yes|y|yep|ok|okay|confirm|save|haan|han|haan ji|ji|ji haan|jee|theek hai|thik hai|kar do|krdo|جی|ہاں)[.! ]*$/i;
const NO = /^(no|n|nope|cancel|nahi|nahin|rehne do|chor do|نہیں)[.! ]*$/i;

export interface RunAgentInput {
  message: string;
  history?: ChatMessage[];
  openDraftId?: string | null;
}

export async function runAgent(
  { message, history = [], openDraftId = null }: RunAgentInput,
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

  const result = await buildGraph(deps).invoke({
    message,
    history,
    openDraft,
    replies: [],
    draft: null,
    // A side question leaves the open entries waiting.
    openDraftId: openDraft?.id ?? null,
  });

  return {
    response: result.replies.join("\n\n"),
    draft:
      result.draft ??
      (result.openDraftId === openDraft?.id && openDraft?.status === "pending"
        ? { id: openDraft.id, actions: openDraft.actions }
        : null),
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

  // Report real balances: someone else may have added entries in the meantime.
  const current = new Map((await store.listCustomers()).map((c) => [c.name, c.balance]));
  const names = [...new Set(draft.actions.map((a) => a.customerName))];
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
  return { response: replies(draft.language).undone, status: "undone" };
}

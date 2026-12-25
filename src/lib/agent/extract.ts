import { ChatOpenAI } from "@langchain/openai";
import { z } from "zod";
import { AppError } from "@/lib/errors";
import type { ChatMessage } from "@/lib/types";

// The model's whole job is to fill in this schema. It never sees balances,
// never picks a customer record and never writes to the database.

const customer = z.string().trim().max(80).regex(/[\p{L}\p{N}]/u, "must contain a name");
const description = z
  .string()
  .trim()
  .max(200)
  .nullish()
  .transform((value) => value || null);
const amount = z
  .number()
  .positive()
  .max(1_000_000)
  .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6, {
    message: "at most 2 decimal places",
  });

const actionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("charge"), customer, amount, description }),
  z.object({ type: z.literal("payment"), customer, amount, description }),
  z.object({ type: z.literal("settle"), customer }),
  z.object({ type: z.literal("create_customer"), customer }),
  z.object({ type: z.literal("delete_customer"), customer }),
]);

const querySchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("balance"), customer }),
  z.object({ type: z.literal("history"), customer }),
  z.object({
    type: z.literal("debtors"),
    min_days: z.number().int().min(0).max(3650).default(0),
  }),
]);

export const extractionSchema = z.object({
  language: z.enum(["en", "ur"]),
  actions: z.array(actionSchema).max(50).default([]),
  queries: z.array(querySchema).max(5).default([]),
  /** True when the actions are a corrected version of saved_entries. */
  changes_saved: z.boolean().default(false),
  clarification: z
    .string()
    .trim()
    .max(300)
    .nullish()
    .transform((value) => value || null),
});

export type Extraction = z.infer<typeof extractionSchema>;
export type ExtractedAction = Extraction["actions"][number];
export type ExtractedQuery = Extraction["queries"][number];

export interface ExtractInput {
  message: string;
  history: ChatMessage[];
  /** Entries still being discussed, and the question we asked about them. */
  open: { actions: ExtractedAction[]; question: string | null } | null;
  /** The last entries saved, which the message may correct. */
  saved: ExtractedAction[] | null;
}

export type Extractor = (input: ExtractInput) => Promise<Extraction>;

const SYSTEM_PROMPT = `You turn a Pakistani shopkeeper's message about customer credit (khata) into JSON. Messages are in English, Roman Urdu or Urdu script, often misspelled. You only report what was said. You never do arithmetic on balances and never guess.

Return ONLY a JSON object:
{
  "language": "en" | "ur",
  "actions": [
    { "type": "charge", "customer": "Ali", "amount": 150, "description": "milk" },
    { "type": "payment", "customer": "Sara", "amount": 200, "description": null },
    { "type": "settle", "customer": "Ahmed" },
    { "type": "create_customer", "customer": "Kamran" },
    { "type": "delete_customer", "customer": "Bilal" }
  ],
  "queries": [
    { "type": "balance", "customer": "Ali" },
    { "type": "history", "customer": "Ali" },
    { "type": "debtors", "min_days": 0 }
  ],
  "changes_saved": false,
  "clarification": null
}

language: judge ONLY the current message, never the conversation. Ignore names: "Usman", "Sara" or "Ali" are names, not Urdu words. "en" if its other words are English ("took", "paid", "bread"), "ur" if they are Roman Urdu ("ne", "diye", "liya", "ka") or Urdu script.

actions, in the order they were said:
- charge: the customer took goods or added to their debt. "Ali took milk 150", "Ali ko 150 ka doodh diya", "Ali ke khate mein 150 likho", "udhaar".
- payment: the customer gave money. "Sara paid 200", "Sara ne 200 diye", "200 wapas kiye", "jama karaye".
- settle: the whole balance is cleared and no amount is given. "Sara paid her tab", "Ahmed cleared everything", "hisaab barabar", "0 krdo", "sab de diya". Never ask for an amount here: the words mean the full balance.
- create_customer: ONLY when the message explicitly asks to add a new customer, or says yes to adding one.
- delete_customer: ONLY when the message explicitly asks to remove a customer from the system.
- One action per amount. If several priced items are listed for one customer, make one action for each.
- If a price is per item ("3 breads, 90 each"), make one action with the total: 270.
- If someone took goods and paid part of it, that is a charge AND a payment.
- amount is in rupees as a plain number: "1.5k" = 1500, "dedh sau" = 150, "dhai sau" = 250, "dedh hazar" = 1500, "dhai hazar" = 2500, "sawa sau" = 125, "paune do sau" = 175, "ek lakh" = 100000.
- "sara" or "saara" can mean "all" in Roman Urdu. In "Zainab ne sara hisaab clear kiya", Zainab is the customer and "sara hisaab" means the whole balance.
- customer is the name as spoken, without "ne", "ko" or "ka". Keep words such as "bhai" that are part of how they are called. Write Urdu-script names in Roman letters.
- Resolve "he", "she", "usne", "uska" from the conversation.

queries:
- balance: how much one person owes, or why their balance is what it is.
- history: what one person bought or paid.
- debtors: who owes money. min_days is the stated number of days if one is given; otherwise 14 if the message says "overdue" or "late"; otherwise 0.

clarification: set this to one short question, in the message's language, when a customer or an amount is missing or the message is not about the ledger. Never invent a missing name or amount. When only one entry is unclear, still return the clear ones as actions.
If asked to undo something saved, use clarification to say that the Undo button does that.

Entries mentioned in the conversation were already saved or discarded. Never return them again as actions unless "saved_entries" is present and the message corrects them.

When "saved_entries" is present, those entries ARE saved in the ledger.
- If the message corrects, removes or adds to them ("no, Sara was 200", "Ali wali entry galat thi", "remove the milk"), set changes_saved to true and return the COMPLETE corrected list that should replace them, plus anything new in the same message. Return an empty list if all of them should go.
- Otherwise set changes_saved to false and return only what is new. Never repeat a saved entry.

When "open_entries" is present, those entries are NOT saved yet. The message may answer open_question, correct an entry, or add more.
- Return the COMPLETE updated list: every open entry, with the correction applied, plus any new ones.
- If the answer picks between similar names, put the full chosen name in that entry.
- If the answer says the person is new, add create_customer for them before their entry.
- Drop an open entry only if the message says to ("remove Ali's entry", "Ali wali hata do"). Keep the others. This is not delete_customer.
- If the message only asks a question, return the query and leave actions empty.

Examples (empty fields left out here; always return all four fields):

message "kaun late hai?" → {"queries":[{"type":"debtors","min_days":14}]}
message "who is overdue" → {"queries":[{"type":"debtors","min_days":14}]}
message "who has to pay me?" → {"queries":[{"type":"debtors","min_days":0}]}

open_entries [{"type":"charge","customer":"Hina","amount":40},{"type":"payment","customer":"Omar","amount":90}], open_question "Which Omar: Omar Sheikh or Omar Butt?"
message "Butt" → {"actions":[{"type":"charge","customer":"Hina","amount":40},{"type":"payment","customer":"Omar Butt","amount":90}]}

open_entries [{"type":"charge","customer":"Hina","amount":40}], open_question null
message "it was 60 actually" → {"actions":[{"type":"charge","customer":"Hina","amount":60}]}
message "Omar ne bhi 30 diye" → {"actions":[{"type":"charge","customer":"Hina","amount":40},{"type":"payment","customer":"Omar","amount":30}]}

open_entries [{"type":"charge","customer":"Hina","amount":40},{"type":"payment","customer":"Omar","amount":90}], open_question null
message "Omar wali nikal do" → {"actions":[{"type":"charge","customer":"Hina","amount":40}]}

saved_entries [{"type":"charge","customer":"Hina Malik","amount":40},{"type":"payment","customer":"Omar Butt","amount":90}]
message "sorry, Hina was 45" → {"changes_saved":true,"actions":[{"type":"charge","customer":"Hina Malik","amount":45},{"type":"payment","customer":"Omar Butt","amount":90}]}
message "Bilal took bread 60" → {"actions":[{"type":"charge","customer":"Bilal","amount":60}]}`;

export function getModelName(): string {
  return process.env.OPENAI_MODEL || "openai/gpt-oss-120b";
}

function parseJson(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end < start) throw new Error("no JSON object in the reply");
  return JSON.parse(text.slice(start, end + 1));
}

/** Calls the model, and once more with the problem explained if the reply is invalid. */
export const extractWithModel: Extractor = async ({ message, history, open, saved }) => {
  const llm = new ChatOpenAI({
    model: getModelName(),
    temperature: 0,
    apiKey: process.env.OPENAI_API_KEY,
    configuration: { baseURL: process.env.OPENAI_BASE_URL },
    // Reading a short message needs little reasoning, and the wait is noticeable.
    ...(process.env.OPENAI_REASONING_EFFORT && {
      modelKwargs: { reasoning_effort: process.env.OPENAI_REASONING_EFFORT },
    }),
    timeout: 20_000,
    maxRetries: 0,
  });

  const request = JSON.stringify({
    conversation: history,
    ...(open && { open_entries: open.actions, open_question: open.question }),
    ...(saved && { saved_entries: saved }),
    message,
  });
  const messages: [string, string][] = [
    ["system", SYSTEM_PROMPT],
    ["user", request],
  ];

  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    let reply = "";
    try {
      reply = (await llm.invoke(messages)).text;
      const extraction = extractionSchema.parse(parseJson(reply));
      const isEmpty =
        !extraction.actions.length && !extraction.queries.length && !extraction.clarification;
      if (open && isEmpty && attempt === 0) {
        throw new Error("open_entries were lost; return the complete updated list in actions");
      }
      return extraction;
    } catch (error) {
      lastError = error;
      if (reply) {
        const problem =
          error instanceof z.ZodError ? z.prettifyError(error) : String(error);
        messages.push(
          ["assistant", reply],
          ["user", `That was not valid: ${problem}\nReturn only the corrected JSON object.`]
        );
      }
    }
  }
  throw new AppError("MODEL_UNAVAILABLE", { cause: lastError });
};

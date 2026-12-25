# Khaata

A LangGraph-powered AI agent that converts natural-language shop talk into structured ledger transactions — built for small shopkeepers who run their businesses on credit (khata).

**Live Demo:** [khaata-ten.vercel.app](https://khaata-ten.vercel.app)

---

## Problem

Small shopkeepers across Pakistan track credit in physical notebooks. Customers buy on tab and pay later. Notebooks get lost, names get mixed up, and there's no way to quickly check who's overdue. Shopkeepers speak naturally — "Ali took milk 150, Sara paid her tab" — but digital tools force structured forms and menus.

## Solution

Type what happened at the counter, in English, Roman Urdu or Urdu. Khaata works out the entries, shows exactly what it understood, and saves them only after you confirm.

## Architecture

```
message → extract → answer   (questions: read the ledger and reply)
             └────→ prepare  (entries: match names, preview balances, store a draft)
                       ↓
              shopkeeper confirms → apply_draft() in Postgres → all saved, or none
```

| Step | What it does | Uses the model? |
|------|--------------|-----------------|
| **extract** | Turns the message into entries checked against a strict schema | Yes, normally one call |
| **answer** | Balances, history and who owes money | No |
| **prepare** | Matches names to customers and asks when unsure | No |
| **confirm** | Saves the draft in a single database transaction | No |

### Design decisions

- **The model never changes a balance.** It only reports what was said. Code picks the customer, does the arithmetic and writes the replies.
- **Unclear means ask.** "Sara Ahmed" is never assumed to be "Sara Bibi". If one name in a message is unclear, the whole message waits.
- **The ledger is append-only.** Undo adds reversing entries. The `ledger_drift` view lists any balance that does not match its history, and should always be empty.
- **Saved entries can be corrected.** "no, Sara was 200" after saving shows exactly what will change, then swaps the old entries for the new ones in one transaction. Undo brings the originals back.
- **Confirming twice saves once.** Double clicks and retries are safe, and simultaneous updates cannot overwrite each other.
- **Corrections are kept.** Replaced drafts stay in the database, showing where the model was wrong.

## Evals

`npm run eval` scores the model on hand-written messages in [`evals/cases.ts`](evals/cases.ts): spelling mistakes, number words ("dedh sau"), follow-ups, and messages where it must ask instead of guess. Latest result with GPT-OSS-120B: **63/64**, including 11/12 on held-out cases.

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Frontend | Next.js 16, shadcn/ui, Tailwind CSS |
| Agent | LangGraph JS (StateGraph) |
| LLM | OpenAI GPT-OSS-120B |
| Database | Supabase (PostgreSQL) |
| Testing | Vitest, embedded Postgres |
| Deployment | Vercel |

## Getting Started

```bash
# 1. Clone
git clone https://github.com/ABDULAH-ab/Khaata.git
cd Khaata

# 2. Install
npm install

# 3. Set up environment
cp .env.example .env.local
# Fill in your Supabase and model keys

# 4. Set up the database
# In the Supabase SQL editor, run each file in supabase/migrations once, in order,
# then supabase/seed.sql if you want sample customers.

# 5. Run
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

### Checks

```bash
npm test           # unit and integration tests, on a throwaway local Postgres
npm run typecheck
npm run lint
npm run eval       # scores the real model; needs the keys in .env.local
```

## Project Structure

```
src/
├── app/api/
│   ├── chat/route.ts         # Message → reply and draft
│   ├── drafts/[id]/route.ts  # Confirm, cancel or undo a draft
│   └── ledger/route.ts       # Customers and balances
├── components/               # Chat, ledger table, landing page
└── lib/
    ├── agent/
    │   ├── graph.ts          # LangGraph flow; confirm, cancel, undo
    │   ├── extract.ts        # Prompt, schema and model call
    │   ├── match-customer.ts # Name matching
    │   ├── resolve.ts        # Entries → real customers and balances
    │   └── replies.ts        # English and Roman Urdu replies
    ├── ledger/               # Database access
    ├── api.ts                # Validation, rate limits, error responses
    └── errors.ts
supabase/migrations/          # Schema, access rules, atomic save and undo
tests/                        # Run against a real Postgres
evals/                        # Model accuracy cases
```

## URLs

| Route | Page |
|-------|------|
| `/` | Landing page |
| `/chat` | Chat terminal + Live ledger |

## License

MIT

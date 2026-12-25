// Scores the real model on evals/cases.ts. Usage: npm run eval
// Only the extraction is called, so nothing is read from or written to the ledger.
import { AppError } from "@/lib/errors";
import { extractWithModel, getModelName, type Extraction } from "@/lib/agent/extract";
import { cases, type EvalCase } from "./cases";

const CONCURRENCY = 4;
const PASS_MARK = Number(process.env.EVAL_PASS_MARK) || 0.9;

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a).toLowerCase() === JSON.stringify(b).toLowerCase();

function problems(expected: EvalCase, got: Extraction): string[] {
  const actions = got.actions.map((a) =>
    "amount" in a ? [a.type, a.customer, a.amount] : [a.type, a.customer]
  );
  const queries = got.queries.map((q) =>
    q.type === "debtors" ? `debtors:${q.min_days}` : `${q.type}:${q.customer}`
  );
  const found: string[] = [];
  if (!same(actions, expected.actions ?? [])) found.push(`actions ${JSON.stringify(actions)}`);
  if (!same(queries, expected.queries ?? [])) found.push(`queries ${JSON.stringify(queries)}`);
  if (got.changes_saved !== Boolean(expected.changesSaved))
    found.push(`changes_saved ${got.changes_saved}`);
  if (Boolean(got.clarification) !== Boolean(expected.asks))
    found.push(`clarification ${JSON.stringify(got.clarification)}`);
  if (expected.language && got.language !== expected.language) found.push(`language ${got.language}`);
  return found;
}

async function main() {
  const results: { test: EvalCase; wrong: string[]; ms: number }[] = [];
  const queue = [...cases];
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      for (let test = queue.shift(); test; test = queue.shift()) {
        const startedAt = Date.now();
        const wrong = await extractWithModel({
          message: test.message,
          history: test.history ?? [],
          open: test.open ?? null,
          saved: test.saved ?? null,
        }).then(
          (got) => problems(test!, got),
          (error) => [`ERROR ${error instanceof AppError ? error.cause : error}`.slice(0, 200)]
        );
        results.push({ test, wrong, ms: Date.now() - startedAt });
      }
    })
  );

  const failed = results.filter((r) => r.wrong.length > 0);
  for (const { test, wrong } of failed) console.log(`✗ ${test.message}\n    ${wrong.join("\n    ")}`);

  console.log(`\nModel: ${getModelName()}`);
  for (const group of new Set(cases.map((c) => c.group))) {
    const inGroup = results.filter((r) => r.test.group === group);
    console.log(`${group.padEnd(12)} ${inGroup.filter((r) => r.wrong.length === 0).length}/${inGroup.length}`);
  }
  const times = results.map((r) => r.ms).sort((a, b) => a - b);
  const score = 1 - failed.length / results.length;
  console.log(`\nAll: ${results.length - failed.length}/${results.length} (${(score * 100).toFixed(0)}%)`);
  console.log(`Time: median ${times[Math.floor(times.length / 2)]} ms, slowest ${times.at(-1)} ms`);
  if (score < PASS_MARK) process.exitCode = 1;
}

void main();

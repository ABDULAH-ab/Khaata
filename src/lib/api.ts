import { createHash } from "crypto";
import { z } from "zod";
import { AppError } from "@/lib/errors";
import type { LedgerStore } from "@/lib/ledger/store";

const MAX_BODY_BYTES = 32_000;

/** Runs a route and turns any failure into a safe JSON error. Details go to the logs. */
export async function handleRoute(
  name: string,
  run: () => Promise<unknown>
): Promise<Response> {
  try {
    return Response.json(await run());
  } catch (error) {
    const known = error instanceof AppError ? error : null;
    if (!known || known.status >= 500) console.error(`[${name}]`, error);
    return Response.json(
      { error: known?.message ?? "Something went wrong. Please try again.", code: known?.code },
      { status: known?.status ?? 500 }
    );
  }
}

export async function readBody<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new AppError("BAD_REQUEST");
  try {
    return schema.parse(JSON.parse(text));
  } catch (error) {
    const message = error instanceof z.ZodError ? error.issues[0]?.message : undefined;
    throw new AppError("BAD_REQUEST", { cause: error, message });
  }
}

/** Per-visitor limit. The address is hashed so it is never stored. */
export async function limitVisitor(
  request: Request,
  store: LedgerStore,
  scope: string,
  perMinute: number
): Promise<void> {
  const address = request.headers.get("x-forwarded-for")?.split(",")[0].trim() || "unknown";
  const visitor = createHash("sha256").update(address).digest("hex").slice(0, 32);
  if (!(await store.takeRateLimit(`${scope}:${visitor}`, perMinute, 60))) {
    throw new AppError("RATE_LIMITED");
  }
}

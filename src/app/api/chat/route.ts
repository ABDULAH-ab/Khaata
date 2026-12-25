import { z } from "zod";
import { extractWithModel } from "@/lib/agent/extract";
import { runAgent } from "@/lib/agent/graph";
import { handleRoute, limitVisitor, readBody } from "@/lib/api";
import { AppError } from "@/lib/errors";
import { createSupabaseStore } from "@/lib/ledger/supabase-store";

export const maxDuration = 60;

const MODEL_CALLS_PER_DAY = Number(process.env.MODEL_CALLS_PER_DAY) || 1000;

const bodySchema = z.object({
  message: z
    .string()
    .trim()
    .min(1, "Message is required")
    .max(2000, "That message is too long. Please send it in smaller parts."),
  conversationHistory: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().transform((text) => text.slice(0, 1000)),
      })
    )
    .max(20)
    .default([]),
  openDraftId: z.uuid().nullish(),
  lastSavedDraftId: z.uuid().nullish(),
});

export async function POST(request: Request) {
  return handleRoute("chat", async () => {
    const body = await readBody(request, bodySchema);
    const store = createSupabaseStore();

    await limitVisitor(request, store, "chat", 20);
    // A hard ceiling on what a public demo can spend on the model.
    if (!(await store.takeRateLimit("chat:all", MODEL_CALLS_PER_DAY, 86_400))) {
      throw new AppError("RATE_LIMITED");
    }

    return runAgent(
      {
        message: body.message,
        history: body.conversationHistory,
        openDraftId: body.openDraftId,
        lastSavedDraftId: body.lastSavedDraftId,
      },
      { store, extract: extractWithModel }
    );
  });
}

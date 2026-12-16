import { z } from "zod";
import { cancelDraft, confirmDraft, undoDraft } from "@/lib/agent/graph";
import { handleRoute, limitVisitor, readBody } from "@/lib/api";
import { AppError } from "@/lib/errors";
import { createSupabaseStore } from "@/lib/ledger/supabase-store";

const bodySchema = z.object({ action: z.enum(["confirm", "cancel", "undo"]) });
const ACTIONS = { confirm: confirmDraft, cancel: cancelDraft, undo: undoDraft };

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  return handleRoute("drafts", async () => {
    const { id } = await params;
    if (!z.uuid().safeParse(id).success) throw new AppError("NOT_FOUND");
    const { action } = await readBody(request, bodySchema);

    const store = createSupabaseStore();
    await limitVisitor(request, store, "drafts", 60);
    return ACTIONS[action](id, store);
  });
}

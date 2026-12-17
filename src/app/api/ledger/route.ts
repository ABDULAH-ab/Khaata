import { handleRoute } from "@/lib/api";
import { createSupabaseStore } from "@/lib/ledger/supabase-store";

export const dynamic = "force-dynamic";

export async function GET() {
  return handleRoute("ledger", async () => ({
    customers: await createSupabaseStore().listCustomers(),
  }));
}

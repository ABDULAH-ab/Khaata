import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import pg from "pg";
import { inject } from "vitest";
import { fromDatabase } from "@/lib/errors";
import type { LedgerStore } from "@/lib/ledger/store";

pg.types.setTypeParser(pg.types.builtins.NUMERIC, Number);
pg.types.setTypeParser(pg.types.builtins.TIMESTAMPTZ, (value) => new Date(value).toISOString());

const SQL_DIR = join(process.cwd(), "supabase");

function connect(database: string, role?: string) {
  return new pg.Pool({
    host: "localhost",
    port: inject("postgresPort"),
    user: "postgres",
    password: "postgres",
    database,
    max: 20,
    options: role ? `-c role=${role}` : undefined,
  });
}

/** A fresh database with every migration applied, as Supabase would have it. */
export async function createTestDatabase({ seed = false } = {}) {
  const name = `test_${Math.random().toString(36).slice(2)}`;
  const root = connect("postgres");
  await root.query(`create database ${name}`);
  await root.query(`do $$ begin
    perform pg_advisory_lock(1);
    if not exists (select from pg_roles where rolname = 'anon') then
      create role anon; create role authenticated; create role service_role bypassrls;
    end if;
    perform pg_advisory_unlock(1);
  end $$`);
  await root.end();

  const admin = connect(name);
  // Supabase grants these roles everything by default; migrations must revoke it.
  await admin.query(`alter default privileges in schema public
    grant all on tables to anon, authenticated, service_role`);
  for (const file of readdirSync(join(SQL_DIR, "migrations")).sort()) {
    await admin.query(readFileSync(join(SQL_DIR, "migrations", file), "utf8"));
  }
  if (seed) await admin.query(readFileSync(join(SQL_DIR, "seed.sql"), "utf8"));

  const server = connect(name, "service_role"); // same rights as the app
  const anon = connect(name, "anon");
  return {
    admin,
    server,
    anon,
    store: createPostgresStore(server),
    async addCustomer(customer: string, balance = 0, aliases: string[] = []) {
      const { rows } = await admin.query(
        "insert into customers (name, aliases) values ($1, $2) returning id",
        [customer, aliases]
      );
      if (balance !== 0) {
        await admin.query(
          "insert into transactions (customer_id, type, amount) values ($1, $2, $3)",
          [rows[0].id, balance > 0 ? "charge" : "payment", Math.abs(balance)]
        );
      }
      return rows[0].id as string;
    },
    async balance(customer: string) {
      const { rows } = await admin.query("select balance from customers where name = $1", [customer]);
      return rows[0]?.balance as number | undefined;
    },
    async count(table: string) {
      return Number((await admin.query(`select count(*) n from ${table}`)).rows[0].n);
    },
    async drift() {
      return (await admin.query("select * from ledger_drift")).rows;
    },
    close: () => Promise.all([admin.end(), server.end(), anon.end()]),
  };
}

export type TestDatabase = Awaited<ReturnType<typeof createTestDatabase>>;

/** The same contract as the Supabase store, over plain SQL. */
function createPostgresStore(db: pg.Pool): LedgerStore {
  const query = async (sql: string, values: unknown[] = []) => {
    try {
      return (await db.query(sql, values)).rows;
    } catch (error) {
      throw fromDatabase(error as Error);
    }
  };
  return {
    listCustomers: () => query("select * from customer_ledger order by balance desc, id"),
    recentTransactions: (id, limit) =>
      query(
        `select id, type, amount, description, created_at from transactions t
         where customer_id = $1 and reverses is null
           and not exists (select 1 from transactions r where r.reverses = t.id)
         order by created_at desc limit $2`,
        [id, limit]
      ),
    createDraft: async (d) =>
      (
        await query(
          `insert into drafts (status, raw_input, language, extraction, actions, question,
             supersedes, replaces, model, latency_ms)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
          [d.status, d.rawInput, d.language, JSON.stringify(d.extraction),
            JSON.stringify(d.actions), d.question, d.supersedes, d.replaces ?? null, d.model, d.latencyMs]
        )
      )[0].id,
    getDraft: async (id) => (await query('select *, raw_input "rawInput", resolved_at "resolvedAt" from drafts where id = $1', [id]))[0] ?? null,
    closeDraft: async (id, status) =>
      (
        await query(
          `update drafts set status = $2, resolved_at = now()
           where id = $1 and status in ('pending', 'needs_input') returning id`,
          [id, status]
        )
      ).length > 0,
    applyDraft: async (id) => void (await query("select apply_draft($1)", [id])),
    undoDraft: async (id) => void (await query("select undo_draft($1)", [id])),
    takeRateLimit: async (key, limit, seconds) =>
      (await query("select take_rate_limit($1, $2, $3) ok", [key, limit, seconds]))[0].ok,
  };
}

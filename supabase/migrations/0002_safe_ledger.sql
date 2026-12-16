-- Safe ledger: closes public access and makes every balance change atomic.
--
-- The rules this file enforces, whatever the application does:
--   1. Only the server (service_role) can touch the data.
--   2. Transactions are append-only. Mistakes are corrected by a reversal.
--   3. A balance only ever moves together with the transaction that explains it.
--   4. A draft is applied completely or not at all, and at most once.

begin;

-- ============================================
-- 1. ACCESS: server only
-- ============================================
drop policy if exists "Allow all for anon" on customers;
drop policy if exists "Allow all for anon" on transactions;

alter table customers enable row level security;
alter table transactions enable row level security;
revoke all on customers, transactions from anon, authenticated;

-- ============================================
-- 2. TABLES
-- ============================================
alter table customers add column if not exists archived_at timestamptz;

-- Archived names can be reused; two active customers cannot share a name.
create unique index if not exists idx_customers_active_name
  on customers (lower(name)) where archived_at is null;

-- What the agent understood from one message, waiting for the shopkeeper.
-- Superseded drafts are kept: they record where the agent was corrected.
create table if not exists drafts (
  id uuid primary key default gen_random_uuid(),
  status text not null check (status in
    ('needs_input', 'pending', 'applied', 'cancelled', 'superseded', 'undone')),
  raw_input text not null,
  language text not null default 'en' check (language in ('en', 'ur')),
  extraction jsonb not null,               -- validated model output
  actions jsonb not null default '[]',     -- resolved against real customers
  question text,                           -- set when status = needs_input
  supersedes uuid references drafts(id),
  result jsonb,
  model text,
  latency_ms integer,
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);
alter table drafts enable row level security;
revoke all on drafts from anon, authenticated;

alter table transactions add column if not exists draft_id uuid references drafts(id);
alter table transactions add column if not exists reverses uuid references transactions(id);
alter table transactions alter column created_at set not null;
alter table transactions add constraint transactions_amount_positive
  check (amount > 0 and amount <= 10000000 and amount = round(amount, 2));
-- A transaction can be reversed only once.
create unique index if not exists idx_transactions_reverses on transactions(reverses);
create index if not exists idx_transactions_draft_id on transactions(draft_id);

-- ============================================
-- 3. APPEND-ONLY LEDGER, BALANCE MOVES WITH IT
-- ============================================
create or replace function forbid_transaction_change() returns trigger
language plpgsql set search_path = public as $$
begin
  raise exception 'transactions are append-only; record a reversal instead';
end $$;

drop trigger if exists transactions_append_only on transactions;
create trigger transactions_append_only before update or delete on transactions
  for each row execute function forbid_transaction_change();

create or replace function apply_transaction_to_balance() returns trigger
language plpgsql set search_path = public as $$
begin
  update customers set
    balance = balance + case new.type when 'charge' then new.amount else -new.amount end,
    last_transaction_at = greatest(last_transaction_at, new.created_at)
  where id = new.customer_id;
  return new;
end $$;

drop trigger if exists transactions_update_balance on transactions;
create trigger transactions_update_balance after insert on transactions
  for each row execute function apply_transaction_to_balance();

-- ============================================
-- 4. APPLY / UNDO A DRAFT
-- ============================================
-- Error messages starting with KHAATA_ are codes the app turns into replies.
create or replace function apply_draft(p_draft_id uuid) returns jsonb
language plpgsql set search_path = public as $$
declare
  d drafts;
  a jsonb;
  created jsonb := '{}';      -- customerRef -> id, for customers made in this draft
  cust customers;
  cust_id uuid;
  entry_type text;
  entry_amount numeric;
  results jsonb := '[]';
begin
  select * into d from drafts where id = p_draft_id for update;
  if not found then raise exception 'KHAATA_NOT_FOUND'; end if;
  if d.status = 'applied' then return d.result; end if;   -- double click, retry
  if d.status <> 'pending' then raise exception 'KHAATA_NOT_PENDING'; end if;
  if d.created_at < now() - interval '1 hour' then raise exception 'KHAATA_EXPIRED'; end if;

  -- Lock in a fixed order so two drafts can never deadlock each other.
  perform 1 from customers
    where id in (select (x->>'customerId')::uuid
                 from jsonb_array_elements(d.actions) x where x->>'customerId' is not null)
    order by id for update;

  for a in select * from jsonb_array_elements(d.actions) loop
    if a->>'type' = 'create_customer' then
      begin
        insert into customers (name) values (a->>'customerName') returning id into cust_id;
      exception when unique_violation then raise exception 'KHAATA_NAME_TAKEN';
      end;
      created := created || jsonb_build_object(a->>'customerRef', cust_id);
      results := results || jsonb_build_object('customerId', cust_id, 'balance', 0);
      continue;
    end if;

    cust_id := coalesce((a->>'customerId')::uuid, (created->>(a->>'customerRef'))::uuid);
    select * into cust from customers where id = cust_id and archived_at is null;
    if not found then raise exception 'KHAATA_CUSTOMER_GONE'; end if;

    case a->>'type'
      when 'charge', 'payment' then
        entry_type := a->>'type';
        entry_amount := (a->>'amount')::numeric;
      when 'settle', 'delete_customer' then
        -- These depend on the balance the shopkeeper was shown.
        if cust.balance <> (a->>'balanceBefore')::numeric then
          raise exception 'KHAATA_BALANCE_CHANGED';
        end if;
        entry_type := case when cust.balance > 0 then 'payment' else 'charge' end;
        entry_amount := abs(cust.balance);
      else raise exception 'unknown action type: %', a->>'type';
    end case;

    if a->>'type' = 'delete_customer' then
      update customers set archived_at = now() where id = cust_id;
    elsif entry_amount <> 0 then
      insert into transactions (customer_id, type, amount, description, raw_input, draft_id)
      values (cust_id, entry_type, entry_amount, a->>'description', d.raw_input, d.id);
    end if;

    select balance into cust.balance from customers where id = cust_id;
    results := results || jsonb_build_object('customerId', cust_id, 'balance', cust.balance);
  end loop;

  update drafts set status = 'applied', result = results, resolved_at = now() where id = d.id;
  return results;
end $$;

create or replace function undo_draft(p_draft_id uuid) returns void
language plpgsql set search_path = public as $$
declare
  d drafts;
  a jsonb;
  i integer := 0;
  cust_id uuid;
begin
  select * into d from drafts where id = p_draft_id for update;
  if not found then raise exception 'KHAATA_NOT_FOUND'; end if;
  if d.status = 'undone' then return; end if;
  if d.status <> 'applied' then raise exception 'KHAATA_NOT_APPLIED'; end if;

  perform 1 from customers
    where id in (select (x->>'customerId')::uuid from jsonb_array_elements(d.result) x)
    order by id for update;

  insert into transactions (customer_id, type, amount, description, raw_input, draft_id, reverses)
  select customer_id, case type when 'charge' then 'payment' else 'charge' end,
         amount, 'Undo: ' || coalesce(nullif(description, ''), type), raw_input, d.id, id
  from transactions where draft_id = d.id and reverses is null;

  for a in select * from jsonb_array_elements(d.actions) loop
    cust_id := (d.result->i->>'customerId')::uuid;
    i := i + 1;
    if a->>'type' = 'delete_customer' then
      begin
        update customers set archived_at = null where id = cust_id;
      exception when unique_violation then raise exception 'KHAATA_NAME_TAKEN';
      end;
    elsif a->>'type' = 'create_customer' then
      -- Leave the customer alone if they have been used since.
      update customers c set archived_at = now() where c.id = cust_id and not exists
        (select 1 from transactions t where t.customer_id = c.id and t.draft_id is distinct from d.id);
    end if;
  end loop;

  update drafts set status = 'undone', resolved_at = now() where id = d.id;
end $$;

-- ============================================
-- 5. READ MODEL
-- ============================================
-- owed_since: date of the oldest charge not yet covered by payments, oldest
-- paid off first. Buying more today does not make an old debt look new.
create or replace view customer_ledger with (security_invoker = true) as
with live as (  -- entries that were not undone
  select t.* from transactions t
  where t.reverses is null
    and not exists (select 1 from transactions r where r.reverses = t.id)
), charges as (
  select customer_id, created_at,
         sum(amount) over (partition by customer_id order by created_at, id) as running,
         sum(amount) over (partition by customer_id) as total
  from live where type = 'charge'
)
select c.id, c.name, c.aliases, c.balance, c.created_at, c.last_transaction_at,
       case when c.balance > 0 then
         (select min(ch.created_at) from charges ch
          where ch.customer_id = c.id and ch.running > ch.total - c.balance)
       end as owed_since
from customers c
where c.archived_at is null;

-- Should always be empty. Proves balances can be rebuilt from history.
create or replace view ledger_drift with (security_invoker = true) as
select c.id, c.name, c.balance as stored,
       coalesce(sum(case t.type when 'charge' then t.amount else -t.amount end), 0) as rebuilt
from customers c left join transactions t on t.customer_id = c.id
group by c.id
having c.balance <> coalesce(sum(case t.type when 'charge' then t.amount else -t.amount end), 0);

-- ============================================
-- 6. RATE LIMITS (shared across serverless instances)
-- ============================================
create table if not exists rate_limits (
  key text not null,
  window_start timestamptz not null,
  hits integer not null default 1,
  primary key (key, window_start)
);
alter table rate_limits enable row level security;
revoke all on rate_limits from anon, authenticated;

-- Counts one request and returns true while the caller is within the limit.
create or replace function take_rate_limit(p_key text, p_limit integer, p_window_seconds integer)
returns boolean language plpgsql set search_path = public as $$
declare
  w timestamptz := to_timestamp(floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds);
  n integer;
begin
  insert into rate_limits (key, window_start) values (p_key, w)
    on conflict (key, window_start) do update set hits = rate_limits.hits + 1
    returning hits into n;
  -- Clear old counters now and then, skipping any another request is using.
  if random() < 0.01 then
    delete from rate_limits where ctid in (
      select ctid from rate_limits where window_start < now() - interval '2 days'
      for update skip locked);
  end if;
  return n <= p_limit;
end $$;

-- ============================================
-- 7. GRANTS
-- ============================================
revoke all on customer_ledger, ledger_drift from anon, authenticated;
revoke execute on function apply_draft(uuid), undo_draft(uuid),
  take_rate_limit(text, integer, integer),
  forbid_transaction_change(), apply_transaction_to_balance()
  from public, anon, authenticated;

-- Even the server cannot edit or delete ledger entries.
revoke all on customers, transactions, drafts from service_role;
grant select, insert, update on customers, drafts to service_role;
grant select, insert on transactions to service_role;
grant select, insert, update, delete on rate_limits to service_role;
grant select on customer_ledger, ledger_drift to service_role;
grant execute on function apply_draft(uuid), undo_draft(uuid),
  take_rate_limit(text, integer, integer) to service_role;

commit;

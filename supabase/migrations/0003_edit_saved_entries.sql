-- Editing saved entries.
--
-- A draft can replace an earlier saved draft. Applying it reverses the old
-- entries and saves the new ones in one transaction, so a correction can never
-- leave both, or neither, in the ledger. Undoing it puts the old entries back.
-- Only drafts made of charges and payments can be replaced: their effect is
-- fully described by their amounts.

begin;

alter table drafts add column if not exists replaces uuid references drafts(id);

create or replace function apply_draft(p_draft_id uuid) returns jsonb
language plpgsql set search_path = public as $$
declare
  d drafts;
  r drafts;                   -- the saved draft this one replaces, if any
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

  if d.replaces is not null then
    select * into r from drafts where id = d.replaces for update;
    if r.status is distinct from 'applied' then raise exception 'KHAATA_ALREADY_CHANGED'; end if;
    if exists (select 1 from jsonb_array_elements(r.actions) x
               where x->>'type' not in ('charge', 'payment')) then
      raise exception 'KHAATA_NOT_EDITABLE';
    end if;
  end if;

  -- Lock in a fixed order so two drafts can never deadlock each other.
  perform 1 from customers
    where id in (select (x->>'customerId')::uuid
                 from jsonb_array_elements(d.actions || coalesce(r.actions, '[]')) x
                 where x->>'customerId' is not null)
    order by id for update;

  if r.id is not null then
    perform undo_draft(r.id, false);
  end if;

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

-- p_restore: when undoing an edit, put back the entries it replaced. Replacing
-- a draft calls this with false, because the replacement takes their place.
drop function if exists undo_draft(uuid);
create or replace function undo_draft(p_draft_id uuid, p_restore boolean default true)
returns void language plpgsql set search_path = public as $$
declare
  d drafts;
  r drafts;
  a jsonb;
  i integer := 0;
  cust_id uuid;
begin
  select * into d from drafts where id = p_draft_id for update;
  if not found then raise exception 'KHAATA_NOT_FOUND'; end if;
  if d.status = 'undone' then return; end if;
  if d.status <> 'applied' then raise exception 'KHAATA_NOT_APPLIED'; end if;
  if p_restore and d.replaces is not null then
    select * into r from drafts where id = d.replaces for update;
  end if;

  perform 1 from customers
    where id in (select customer_id from transactions where draft_id = d.id
                 union select (x->>'customerId')::uuid
                 from jsonb_array_elements(coalesce(r.actions, '[]')) x)
    order by id for update;

  -- Reverse each entry once, even if this draft was restored after an earlier undo.
  insert into transactions (customer_id, type, amount, description, raw_input, draft_id, reverses)
  select t.customer_id, case t.type when 'charge' then 'payment' else 'charge' end,
         t.amount, 'Undo: ' || coalesce(nullif(t.description, ''), t.type), t.raw_input, d.id, t.id
  from transactions t
  where t.draft_id = d.id and t.reverses is null
    and not exists (select 1 from transactions x where x.reverses = t.id);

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

  if r.id is not null and r.status = 'undone' then
    insert into transactions (customer_id, type, amount, description, raw_input, draft_id)
    select (x->>'customerId')::uuid, x->>'type', (x->>'amount')::numeric,
           x->>'description', r.raw_input, r.id
    from jsonb_array_elements(r.actions) x;
    update drafts set status = 'applied', resolved_at = now() where id = r.id;
  end if;
end $$;

revoke execute on function undo_draft(uuid, boolean) from public, anon, authenticated;
grant execute on function undo_draft(uuid, boolean) to service_role;

commit;

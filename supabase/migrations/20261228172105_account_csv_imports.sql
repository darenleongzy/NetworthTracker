-- Import records are owner-readable but writable only through validated functions.
create table public.account_csv_exports (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  accounts jsonb not null,
  rows jsonb not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '30 days'
);
create table public.account_csv_imports (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  export_id uuid not null references public.account_csv_exports(id),
  source text not null default 'csv_upload' check (source = 'csv_upload'),
  filename text not null,
  file_fingerprint text not null,
  changes jsonb not null,
  unchanged_count integer not null default 0,
  omitted_count integer not null default 0,
  statement_date date,
  status text not null default 'preview' check (status in ('preview', 'applied')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '24 hours',
  applied_at timestamptz,
  snapshot_pending boolean not null default false,
  snapshot_error text,
  snapshot_attempts integer not null default 0
);
create table public.account_csv_additions (
  export_id uuid not null references public.account_csv_exports(id) on delete cascade,
  row_id text not null,
  import_id uuid not null references public.account_csv_imports(id) on delete cascade,
  primary key (export_id, row_id)
);
alter table public.account_history_events add column import_id uuid references public.account_csv_imports(id) on delete set null;
create index account_csv_exports_owner on public.account_csv_exports(user_id, created_at);
create index account_csv_imports_owner on public.account_csv_imports(user_id, created_at desc);
alter table public.account_csv_exports enable row level security;
alter table public.account_csv_imports enable row level security;
alter table public.account_csv_additions enable row level security;
revoke all on public.account_csv_exports, public.account_csv_imports, public.account_csv_additions from anon, authenticated;
grant select on public.account_csv_exports, public.account_csv_imports to authenticated;
create policy csv_export_owner on public.account_csv_exports for select to authenticated using (user_id = (select auth.uid()));
create policy csv_import_owner on public.account_csv_imports for select to authenticated using (user_id = (select auth.uid()));
-- Existing clients can write manual history, but cannot forge an import receipt.
alter policy "Users can insert own account history events" on public.account_history_events
  with check (auth.uid() = user_id and import_id is null and not (metadata ? 'source'));

-- Revision includes additions and deletions, not just updates to existing rows.
alter table public.accounts add column holdings_revision bigint not null default 0;
create function public.csv_bump_account_revision() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if TG_OP = 'DELETE' then
    update public.accounts set holdings_revision = holdings_revision + 1 where id = old.account_id;
    return old;
  end if;
  update public.accounts set holdings_revision = holdings_revision + 1 where id = new.account_id;
  if TG_OP = 'UPDATE' and old.account_id <> new.account_id then
    update public.accounts set holdings_revision = holdings_revision + 1 where id = old.account_id;
  end if;
  return new;
end $$;
create trigger cash_csv_revision after insert or update or delete on public.cash_holdings
  for each row execute function public.csv_bump_account_revision();
create trigger stock_csv_revision after insert or update or delete on public.stock_holdings
  for each row execute function public.csv_bump_account_revision();

-- Serialize creation across ALL writers, including the existing web/mobile forms.
-- Existing duplicate positions remain editable; new duplicate identities are rejected.
create function public.csv_guard_holding_identity() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.accounts where id = new.account_id for update;
  if TG_TABLE_NAME = 'stock_holdings' then
    if TG_OP = 'UPDATE' and new.account_id = old.account_id and new.ticker = old.ticker then return new; end if;
    if exists(select 1 from public.stock_holdings where account_id = new.account_id and upper(ticker) = upper(new.ticker) and id <> new.id) then
      raise exception 'Ticker already exists. Update the existing holding.';
    end if;
  else
    if TG_OP = 'UPDATE' and new.account_id = old.account_id and new.currency = old.currency and new.label is not distinct from old.label then return new; end if;
    if exists(select 1 from public.cash_holdings where account_id = new.account_id and currency = new.currency and coalesce(label,'') = coalesce(new.label,'') and id <> new.id) then
      raise exception 'Cash holding already exists. Update it or choose a distinct label.';
    end if;
  end if;
  return new;
end $$;
create trigger cash_csv_identity before insert or update on public.cash_holdings for each row execute function public.csv_guard_holding_identity();
create trigger stock_csv_identity before insert or update on public.stock_holdings for each row execute function public.csv_guard_holding_identity();
revoke all on function public.csv_guard_holding_identity() from public,anon,authenticated;

create function public.csv_account_rows(ids uuid[]) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(r order by r->>'account_id', r->>'holding_id'), '[]'::jsonb) from (
    select jsonb_build_object('account_id', a.id, 'account_name', a.name, 'account_type', a.type,
      'kind', 'cash', 'holding_id', h.id, 'row_id', h.id, 'label', coalesce(h.label, ''),
      'ticker', '', 'currency', h.currency, 'balance', h.balance::text,
      'shares', '', 'average_price', '', 'version', h.updated_at::text) r
    from public.accounts a join public.cash_holdings h on h.account_id = a.id
    where a.id = any(ids) and a.user_id = auth.uid()
    union all
    select jsonb_build_object('account_id', a.id, 'account_name', a.name, 'account_type', a.type,
      'kind', 'stock', 'holding_id', h.id, 'row_id', h.id, 'label', '',
      'ticker', h.ticker, 'currency', coalesce(p.currency, ''), 'balance', '',
      'shares', h.shares::text, 'average_price', h.cost_basis_per_share::text, 'version', h.updated_at::text)
    from public.accounts a join public.stock_holdings h on h.account_id = a.id
    left join public.stock_prices p on p.ticker = h.ticker
    where a.id = any(ids) and a.user_id = auth.uid()
  ) t;
$$;

create function public.create_account_csv_export(ids uuid[]) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare result public.account_csv_exports; selected jsonb; items jsonb;
begin
  if auth.uid() is null then raise exception 'Not authenticated'; end if;
  perform pg_advisory_xact_lock(hashtextextended(auth.uid()::text, 1201));
  delete from public.account_csv_imports where user_id = auth.uid() and status = 'preview' and expires_at < now();
  delete from public.account_csv_exports e where e.user_id = auth.uid() and e.expires_at < now()
    and not exists(select 1 from public.account_csv_imports i where i.export_id = e.id);
  if cardinality(ids) not between 1 and 100 then raise exception 'Select 1 to 100 accounts'; end if;
  if exists (select 1 from unnest(ids) id where not exists (
    select 1 from public.accounts a where a.id = id and a.user_id = auth.uid())) then
    raise exception 'Account not found';
  end if;
  if (select count(*) from public.account_csv_exports where user_id = auth.uid() and created_at > now() - interval '1 hour') >= 10 then
    raise exception 'Export limit reached. Try again later.';
  end if;
  select jsonb_agg(jsonb_build_object('id', id, 'name', name, 'type', type, 'revision', holdings_revision::text))
    into selected from public.accounts where id = any(ids) and user_id = auth.uid();
  items := public.csv_account_rows(ids);
  if jsonb_array_length(items) > 1000 then raise exception 'Select fewer accounts (maximum 1000 holdings)'; end if;
  insert into public.account_csv_exports(user_id, accounts, rows) values (auth.uid(), selected, items) returning * into result;
  return to_jsonb(result);
end $$;

create function public.csv_decimal(value text) returns text
language plpgsql immutable set search_path = '' as $$
begin
  if value is null or value !~ '^-?[0-9]{1,15}(\.[0-9]{1,8})?$' then
    raise exception 'Use a decimal number with at most 15 integer and 8 decimal digits';
  end if;
  return trim_scale(value::numeric)::text;
end $$;

create function public.preview_account_csv_import(export_key uuid, original_filename text, fingerprint text, input_rows jsonb, as_of date default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare ex public.account_csv_exports; result public.account_csv_imports;
  r jsonb; old_row jsonb; new_row jsonb; account_row jsonb; changes jsonb := '[]';
  warnings jsonb; seen text[] := '{}'; unchanged integer := 0; field text; canonical_changes jsonb;
begin
  if auth.uid() is null then raise exception 'Not authenticated'; end if;
  perform pg_advisory_xact_lock(hashtextextended(auth.uid()::text, 1201));
  select * into ex from public.account_csv_exports where id = export_key and user_id = auth.uid();
  if not found or ex.expires_at <= now() then raise exception 'Export expired or unavailable. Download a new template.'; end if;
  if jsonb_typeof(input_rows) <> 'array' or jsonb_array_length(input_rows) not between 1 and 1000 or octet_length(input_rows::text) > 2097152 then
    raise exception 'Upload 1 to 1000 rows, maximum 2 MB';
  end if;
  if length(original_filename) not between 1 and 180 or original_filename ~ '[[:cntrl:]/\\]' or original_filename !~* '\.csv$' then
    raise exception 'Invalid CSV filename';
  end if;
  if fingerprint !~ '^[a-f0-9]{64}$' then raise exception 'Invalid file fingerprint'; end if;
  if as_of > current_date then raise exception 'Statement date cannot be in the future'; end if;
  if (select count(*) from public.account_csv_imports where user_id = auth.uid() and created_at > now() - interval '1 hour') >= 20 then
    raise exception 'Upload limit reached. Try again later.';
  end if;
  -- Matching bytes return the existing receipt/preview, even after a rename.
  select * into result from public.account_csv_imports where user_id = auth.uid() and file_fingerprint = fingerprint
    and export_id = export_key and (status = 'applied' or expires_at > now()) order by created_at desc limit 1;
  if found then return to_jsonb(result); end if;
  for r in select value from jsonb_array_elements(input_rows) loop
    if jsonb_typeof(r) <> 'object' or exists(select 1 from jsonb_object_keys(r) k where k not in
      ('action','row_id','account_id','holding_id','account_name','account_type','kind','label','ticker','currency','balance','shares','average_price','zero_cost_reason'))
      or (select count(*) from jsonb_object_keys(r)) <> 14 then raise exception 'Invalid row fields'; end if;
    if exists(select 1 from jsonb_each(r) e where jsonb_typeof(e.value) <> 'string') then raise exception 'Row values must be strings'; end if;
    if coalesce(r->>'row_id', '') !~ '^[A-Za-z0-9_-]{1,64}$' or r->>'row_id' = any(seen) then
      raise exception 'Each row needs a unique row_id';
    end if;
    seen := array_append(seen, r->>'row_id');
    select value into account_row from jsonb_array_elements(ex.accounts) where value->>'id' = r->>'account_id';
    if account_row is null or not exists(select 1 from public.accounts where id = (r->>'account_id')::uuid and user_id = auth.uid() and type::text = account_row->>'type') then
      raise exception 'Account not found in export';
    end if;
    if coalesce(r->>'action','') not in ('update', 'add') or coalesce(r->>'kind','') not in ('cash', 'stock') then raise exception 'Invalid action or holding type'; end if;
    if r->>'account_type' is distinct from account_row->>'type' or r->>'account_name' is distinct from account_row->>'name' then
      raise exception 'Do not change account name or type in the template';
    end if;
    old_row := null;
    if r->>'action' = 'update' then
      select value into old_row from jsonb_array_elements(ex.rows) where value->>'holding_id' = r->>'holding_id';
      if old_row is null or old_row->>'row_id' is distinct from r->>'row_id' or old_row->>'account_id' is distinct from r->>'account_id'
         or old_row->>'kind' is distinct from r->>'kind' then raise exception 'Holding does not match export'; end if;
    elsif coalesce(r->>'holding_id', '') <> '' then raise exception 'New holdings must have an empty holding_id';
    end if;
    new_row := r - 'action' - 'zero_cost_reason';
    warnings := '[]';
    if length(coalesce(r->>'label', '')) > 200 or length(coalesce(r->>'zero_cost_reason', '')) > 300 then raise exception 'Label or reason too long'; end if;
    if coalesce(r->>'label', '') ~ '^[[:space:]]*[=+@-]' or coalesce(r->>'label','') ~ '[[:cntrl:]]' then raise exception 'Unsafe label'; end if;
    if r->>'kind' = 'stock' then
      if account_row->>'type' <> 'investment' or coalesce(r->>'label','') <> '' or coalesce(r->>'balance','') <> '' then raise exception 'Invalid stock row'; end if;
      if coalesce(r->>'ticker','') !~ '^[A-Z0-9.^=-]{1,25}$' then raise exception 'Invalid ticker'; end if;
      if old_row is not null and (r->>'ticker' is distinct from old_row->>'ticker' or r->>'currency' is distinct from old_row->>'currency') then
        raise exception 'Ticker and price unit cannot be changed';
      end if;
      if not exists (select 1 from public.stock_prices where ticker = r->>'ticker' and currency = r->>'currency' and currency ~ '^[A-Za-z]{3}$') then
        raise exception 'Price unit unavailable or mismatched. Refresh prices and export again.';
      end if;
      new_row := new_row || jsonb_build_object('shares', public.csv_decimal(r->>'shares'), 'average_price', public.csv_decimal(r->>'average_price'));
      if (new_row->>'shares')::numeric < 0 or (new_row->>'average_price')::numeric < 0 then raise exception 'Shares and average price cannot be negative'; end if;
      if old_row is null or (old_row->>'shares')::numeric <> (new_row->>'shares')::numeric then
        warnings := warnings || jsonb_build_array(r->>'row_id' || ':average_price');
      end if;
      if (new_row->>'average_price')::numeric = 0 and (new_row->>'shares')::numeric > 0 then
        warnings := warnings || jsonb_build_array(r->>'row_id' || ':zero_cost');
      end if;
      new_row := new_row || jsonb_build_object('total_cost', trim_scale((new_row->>'shares')::numeric * (new_row->>'average_price')::numeric)::text);
    else
      if coalesce(r->>'ticker','') <> '' or coalesce(r->>'shares','') <> '' or coalesce(r->>'average_price','') <> '' then raise exception 'Invalid cash row'; end if;
      if coalesce(r->>'currency','') not in ('USD','EUR','GBP','SGD','JPY','AUD','CAD','CHF','CNY','HKD') then raise exception 'Unsupported currency'; end if;
      new_row := new_row || jsonb_build_object('balance', public.csv_decimal(r->>'balance'));
      if account_row->>'type' = 'cpf' and (r->>'currency' <> 'SGD' or r->>'label' not in ('OA','SA','MA') or (new_row->>'balance')::numeric < 0
        or (old_row is not null and old_row->>'label' is distinct from r->>'label')) then raise exception 'CPF requires fixed OA/SA/MA labels, SGD and nonnegative balances'; end if;
    end if;
    if old_row is not null then
      foreach field in array array['balance','shares','average_price'] loop
        if old_row->>field <> '' then old_row := old_row || jsonb_build_object(field, public.csv_decimal(old_row->>field)); end if;
      end loop;
      if (new_row - 'total_cost') = (old_row - 'version') then unchanged := unchanged + 1; continue; end if;
      if not exists (select 1 from jsonb_array_elements(public.csv_account_rows(array[(r->>'account_id')::uuid])) x
        where x->>'holding_id' = old_row->>'holding_id' and x->>'version' = old_row->>'version') then
        raise exception 'Holding changed since export. Download a new template.';
      end if;
    end if;
    if r->>'kind' = 'stock' and (new_row->>'average_price')::numeric = 0 and (new_row->>'shares')::numeric > 0
      and length(trim(coalesce(r->>'zero_cost_reason',''))) < 3 then raise exception 'Explain a zero average price in zero_cost_reason'; end if;
    changes := changes || jsonb_build_array(jsonb_build_object('row_id', r->>'row_id', 'action', r->>'action',
      'before', old_row, 'after', new_row, 'warnings', warnings, 'zero_cost_reason', coalesce(r->>'zero_cost_reason','')));
  end loop;
  -- Semantic duplicates also cover formatting/reordering and filename changes.
  select coalesce(jsonb_agg(value order by value->>'row_id'), '[]') into changes from jsonb_array_elements(changes);
  canonical_changes := changes;
  select i.* into result from public.account_csv_imports i where i.user_id = auth.uid() and i.export_id = export_key and i.changes = canonical_changes
    and (i.status = 'applied' or i.expires_at > now()) order by i.created_at desc limit 1;
  if found then return to_jsonb(result); end if;
  insert into public.account_csv_imports(user_id, export_id, filename, file_fingerprint, changes, unchanged_count, omitted_count, statement_date)
    values(auth.uid(), export_key, original_filename, fingerprint, changes, unchanged,
      (select count(*) from jsonb_array_elements(ex.rows) e where not exists(select 1 from jsonb_array_elements(input_rows) incoming where incoming->>'holding_id' = e->>'holding_id' and incoming->>'action' = 'update')), as_of) returning * into result;
  return to_jsonb(result);
end $$;

create function public.confirm_account_csv_import(batch_key uuid, acknowledgements text[]) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare batch public.account_csv_imports; change jsonb; r jsonb; old_row jsonb; current_row jsonb;
  account_key uuid; holding_key uuid; ids uuid[]; warning text; event_kind text;
begin
  if auth.uid() is null then raise exception 'Not authenticated'; end if;
  select * into batch from public.account_csv_imports where id = batch_key and user_id = auth.uid() for update;
  if not found then raise exception 'Import not found'; end if;
  if batch.status = 'applied' then return to_jsonb(batch); end if;
  if batch.expires_at <= now() then raise exception 'Preview expired. Upload again.'; end if;
  if jsonb_array_length(batch.changes) = 0 then raise exception 'No changes to apply'; end if;
  select array_agg(distinct (value->'after'->>'account_id')::uuid) into ids from jsonb_array_elements(batch.changes);
  perform 1 from public.accounts where id = any(ids) order by id for update;
  if exists (select 1 from unnest(ids) id where not exists(select 1 from public.accounts a where a.id = id and a.user_id = auth.uid())) then raise exception 'Account unavailable'; end if;
  for change in select value from jsonb_array_elements(batch.changes) loop
    r := change->'after'; old_row := nullif(change->'before', 'null'::jsonb); account_key := (r->>'account_id')::uuid;
    if not exists(select 1 from public.accounts where id = account_key and type::text = r->>'account_type') then raise exception 'Account type changed. Export again.'; end if;
    for warning in select jsonb_array_elements_text(change->'warnings') loop
      if not coalesce(warning = any(acknowledgements), false) then raise exception 'Confirm average price and zero-cost warnings for each changed stock position'; end if;
    end loop;
    if old_row is not null then
      holding_key := (r->>'holding_id')::uuid;
      if r->>'kind' = 'stock' then perform 1 from public.stock_holdings where id = holding_key for update;
      else perform 1 from public.cash_holdings where id = holding_key for update; end if;
      select value into current_row from jsonb_array_elements(public.csv_account_rows(array[account_key])) where value->>'holding_id' = r->>'holding_id';
      if current_row is null or current_row->>'version' is distinct from old_row->>'version' then raise exception 'Holding changed after preview. Export and review again.'; end if;
      if r->>'kind' = 'stock' and current_row->>'currency' is distinct from r->>'currency' then raise exception 'Holding currency changed after preview. Export and review again.'; end if;
    else
      insert into public.account_csv_additions(export_id, row_id, import_id) values(batch.export_id, r->>'row_id', batch.id);
      if r->>'kind' = 'stock' and exists(select 1 from public.stock_holdings where account_id = account_key and ticker = r->>'ticker') then
        raise exception 'Ticker already exists. Export again and update the existing holding.';
      end if;
      if r->>'kind' = 'cash' and exists(select 1 from public.cash_holdings where account_id = account_key and currency = r->>'currency' and coalesce(label,'') = r->>'label') then
        raise exception 'Cash holding already exists. Export again and update it.';
      end if;
      holding_key := gen_random_uuid();
    end if;
    if r->>'kind' = 'stock' then
      if old_row is null then
        insert into public.stock_holdings(id, account_id, ticker, shares, cost_basis_per_share) values(holding_key, account_key, r->>'ticker', (r->>'shares')::numeric, (r->>'average_price')::numeric);
      else update public.stock_holdings set shares = (r->>'shares')::numeric, cost_basis_per_share = (r->>'average_price')::numeric where id = holding_key; end if;
      event_kind := case when old_row is null then 'stock_holding_created' else 'stock_holding_updated' end;
    else
      if old_row is null then
        insert into public.cash_holdings(id, account_id, label, currency, balance) values(holding_key, account_key, nullif(r->>'label',''), r->>'currency', (r->>'balance')::numeric);
      else update public.cash_holdings set label = nullif(r->>'label',''), currency = r->>'currency', balance = (r->>'balance')::numeric where id = holding_key; end if;
      event_kind := case when old_row is null then 'cash_holding_created' else 'cash_holding_updated' end;
    end if;
    insert into public.account_history_events(user_id, account_id, event_type, event_label, import_id, metadata)
      values(auth.uid(), account_key, event_kind, 'CSV upload: ' || (r->>'account_name'), batch.id,
        jsonb_build_object('source','csv_upload','filename',batch.filename,'before',old_row,'after',r,
          'zero_cost_reason',change->>'zero_cost_reason','statement_date',batch.statement_date));
  end loop;
  update public.account_csv_imports set status = 'applied', applied_at = clock_timestamp(), snapshot_pending = true
    where id = batch.id returning * into batch;
  return to_jsonb(batch);
end $$;

-- Complete refresh only if the holdings revision still matches the valued data.
create function public.complete_csv_snapshot(batch_key uuid, valuations jsonb, failure text default null) returns boolean
language plpgsql security definer set search_path = '' as $$
declare batch public.account_csv_imports; v jsonb; a public.accounts; expected integer;
  h record; quote jsonb; unit text; rate numeric; price numeric; total numeric;
begin
  select * into batch from public.account_csv_imports where id = batch_key and user_id = auth.uid() and status = 'applied' for update;
  if not found then raise exception 'Import not found'; end if;
  if not batch.snapshot_pending then return true; end if;
  if failure is not null then
    update public.account_csv_imports set snapshot_error = left(failure, 300), snapshot_attempts = snapshot_attempts + 1 where id = batch_key;
    return false;
  end if;
  select count(distinct value->'after'->>'account_id') into expected from jsonb_array_elements(batch.changes);
  if coalesce(jsonb_typeof(valuations),'') <> 'array' then raise exception 'Missing valuations'; end if;
  if jsonb_array_length(valuations) <> expected or (select count(distinct value->>'account_id') from jsonb_array_elements(valuations)) <> expected then raise exception 'Missing valuations'; end if;
  for v in select value from jsonb_array_elements(valuations) order by value->>'account_id' loop
    if not exists(select 1 from jsonb_array_elements(batch.changes) c where c->'after'->>'account_id' = v->>'account_id') then raise exception 'Unexpected account'; end if;
    select * into a from public.accounts where id = (v->>'account_id')::uuid and user_id = auth.uid() for update;
    if not found or a.holdings_revision::text is distinct from v->>'revision' then raise exception 'Holdings changed during refresh. Retry.'; end if;
    if coalesce(v->>'currency','') !~ '^[A-Z]{3}$' then raise exception 'Invalid valuation currency'; end if;
    total := 0;
    for h in select balance,currency from public.cash_holdings where account_id = a.id loop
      if h.currency = v->>'currency' then rate := 1;
      else
        if coalesce(v->'rates'->>h.currency,'') !~ '^[0-9]{1,15}(\.[0-9]{1,18})?$' then raise exception 'Exchange rate unavailable'; end if;
        rate := (v->'rates'->>h.currency)::numeric;
      end if;
      if rate <= 0 then raise exception 'Invalid exchange rate'; end if;
      total := total + h.balance / rate;
    end loop;
    for h in select ticker,shares from public.stock_holdings where account_id = a.id and shares <> 0 loop
      quote := v->'prices'->h.ticker;
      if coalesce(quote->>'price','') !~ '^[0-9]{1,15}(\.[0-9]{1,18})?$' then raise exception 'Stock price unavailable'; end if;
      price := (quote->>'price')::numeric; unit := quote->>'currency';
      if price <= 0 then raise exception 'Invalid stock price'; end if;
      if unit = 'GBp' then price := price / 100; unit := 'GBP'; end if;
      if unit = v->>'currency' then rate := 1;
      else
        if coalesce(v->'rates'->>unit,'') !~ '^[0-9]{1,15}(\.[0-9]{1,18})?$' then raise exception 'Exchange rate unavailable'; end if;
        rate := (v->'rates'->>unit)::numeric;
      end if;
      if rate <= 0 then raise exception 'Invalid exchange rate'; end if;
      total := total + h.shares * price / rate;
    end loop;
    total := round(total, 8);
    if total::text !~ '^-?[0-9]{1,30}(\.[0-9]{1,8})?$' then raise exception 'Invalid valuation total'; end if;
    insert into public.account_value_snapshots(user_id, account_id, account_type, total_value, currency, snapshot_date)
      values(auth.uid(), a.id, a.type, total, v->>'currency', (now() at time zone 'UTC')::date)
      on conflict(account_id, snapshot_date) do update set total_value = excluded.total_value, currency = excluded.currency;
  end loop;
  update public.account_csv_imports set snapshot_pending = false, snapshot_error = null, snapshot_attempts = snapshot_attempts + 1 where id = batch_key;
  return true;
end $$;

revoke all on function public.csv_bump_account_revision(), public.csv_account_rows(uuid[]), public.csv_decimal(text),
  public.create_account_csv_export(uuid[]), public.preview_account_csv_import(uuid,text,text,jsonb,date),
  public.confirm_account_csv_import(uuid,text[]), public.complete_csv_snapshot(uuid,jsonb,text) from public, anon, authenticated;
grant execute on function public.create_account_csv_export(uuid[]), public.preview_account_csv_import(uuid,text,text,jsonb,date),
  public.confirm_account_csv_import(uuid,text[]), public.complete_csv_snapshot(uuid,jsonb,text) to authenticated;

-- Normal CPF edits share the atomic/version-checked boundary used by imports.
create function public.update_cpf_balances_checked(account_key uuid, proposed jsonb, expected jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare a public.accounts; item jsonb; h public.cash_holdings; old_values jsonb := '{}'; new_values jsonb := '{}'; seen text[] := '{}';
begin
  select * into a from public.accounts where id = account_key and user_id = auth.uid() and type = 'cpf' for update;
  if not found then raise exception 'CPF account not found'; end if;
  if jsonb_typeof(proposed) <> 'array' or jsonb_array_length(proposed) not between 1 and 3 then raise exception 'Invalid CPF balances'; end if;
  for item in select value from jsonb_array_elements(proposed) loop
    if coalesce(item->>'label','') not in ('OA','SA','MA') or item->>'label' = any(seen) or public.csv_decimal(item->>'balance')::numeric < 0 then raise exception 'Invalid CPF balance'; end if;
    seen := array_append(seen, item->>'label');
    if (select count(*) from public.cash_holdings where account_id = account_key and label = item->>'label') > 1 then raise exception 'Duplicate CPF sub-accounts need correction'; end if;
    select * into h from public.cash_holdings where account_id = account_key and label = item->>'label' for update;
    if (h.id is not null and h.updated_at is distinct from (expected->>(item->>'label'))::timestamptz)
      or (h.id is null and expected->>(item->>'label') is not null) then raise exception 'CPF balances changed. Refresh and review before saving.'; end if;
    old_values := old_values || jsonb_build_object(item->>'label', coalesce(h.balance,0));
    new_values := new_values || jsonb_build_object(item->>'label', (item->>'balance')::numeric);
    if h.id is null then
      insert into public.cash_holdings(account_id,label,currency,balance) values(account_key,item->>'label','SGD',(item->>'balance')::numeric);
    elsif h.balance is distinct from (item->>'balance')::numeric then
      update public.cash_holdings set balance=(item->>'balance')::numeric,currency='SGD' where id=h.id;
    end if;
  end loop;
  if old_values <> new_values then
    insert into public.account_history_events(user_id,account_id,event_type,event_label,metadata)
      values(auth.uid(),account_key,'cpf_holdings_updated','Updated CPF balances in ' || a.name,jsonb_build_object('before',old_values,'after',new_values));
  end if;
end $$;
revoke all on function public.update_cpf_balances_checked(uuid,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.update_cpf_balances_checked(uuid,jsonb,jsonb) to authenticated;

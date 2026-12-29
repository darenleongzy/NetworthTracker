// @vitest-environment node
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";

let db: PGlite;
let user: string, other: string, account: string, stock: string;
const migration = "supabase/migrations/20261228172105_account_csv_imports.sql";
// SQL JSON fixtures intentionally cover heterogeneous row shapes.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Obj = Record<string, any>;
async function scalar(sql: string, args: unknown[] = []) {
  return (await db.query<{ value: Obj }>(sql, args)).rows[0]?.value;
}
async function exportRows() { return scalar("select public.create_account_csv_export(array[$1::uuid]) as value", [account]); }
function input(ex: Obj, overrides: Obj = {}) {
  const row = Object.fromEntries(Object.entries(ex.rows[0]).filter(([key]) => key !== "version"));
  return { ...row, action: "update", zero_cost_reason: "", ...overrides };
}
async function preview(ex: Obj, rows: Obj[]) {
  return scalar("select public.preview_account_csv_import($1,'test.csv',$2,$3::jsonb) as value", [ex.id, randomUUID().replaceAll("-", "").repeat(2), JSON.stringify(rows)]);
}
async function confirm(batch: Obj, acknowledgements: string[] = []) {
  return scalar("select public.confirm_account_csv_import($1,$2::text[]) as value", [batch.id, acknowledgements]);
}

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`create schema auth; create role authenticated; create role anon;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql as 'select nullif(current_setting(''request.jwt.claim.sub'',true),'''')::uuid';
    create function auth.role() returns text language sql as 'select ''authenticated''::text';
    grant usage on schema auth to authenticated, anon;`);
  for (const file of ["001_initial_schema.sql", "004_cpf_srs_account_types.sql", "005_cpf_sub_accounts.sql", "013_account_history.sql"]) {
    await db.exec(readFileSync(`supabase/migrations/${file}`, "utf8"));
  }
  await db.exec("alter table public.stock_prices add column currency text default 'USD';");
  await db.exec(readFileSync(migration, "utf8"));
}, 30000);
afterAll(async () => { await db?.close(); });
beforeEach(async () => {
  user = randomUUID(); other = randomUUID(); account = randomUUID(); stock = randomUUID();
  await db.query("insert into auth.users values($1),($2)", [user, other]);
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [user]);
  await db.query("insert into public.accounts(id,user_id,name,type) values($1,$2,'Brokerage','investment')", [account, user]);
  await db.query("insert into public.stock_prices(ticker,price,currency) values('AAPL',150,'USD') on conflict(ticker) do nothing");
  await db.query("insert into public.stock_holdings(id,account_id,ticker,shares,cost_basis_per_share) values($1,$2,'AAPL',10,100)", [stock, account]);
});

describe("CSV database transactions and access control", () => {
  it("round trip is a no-op, including formatted decimals", async () => {
    const ex = await exportRows(); const batch = await preview(ex, [input(ex, { shares: "10.00", average_price: "100.0" })]);
    expect(batch.changes).toEqual([]); expect(batch.unchanged_count).toBe(1);
  });
  it("requires average-price acknowledgement even when unchanged, records filename, and retries once", async () => {
    const ex = await exportRows(); const batch = await preview(ex, [input(ex, { shares: "15" })]);
    await expect(confirm(batch)).rejects.toThrow(/average price/);
    const warnings = batch.changes.flatMap((c: Obj) => c.warnings);
    expect((await confirm(batch, warnings)).snapshot_pending).toBe(true);
    await confirm(batch, warnings);
    const events = await db.query<Obj>("select * from account_history_events where import_id=$1", [batch.id]);
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0].metadata).toMatchObject({ source: "csv_upload", filename: "test.csv", before: { shares: "10" }, after: { shares: "15" } });
  });
  it("rejects blank average, negative shares, and zero cost without reason", async () => {
    const ex = await exportRows();
    await expect(preview(ex, [input(ex, { shares: "15", average_price: "" })])).rejects.toThrow(/decimal/);
    await expect(preview(ex, [input(ex, { shares: "-1" })])).rejects.toThrow(/negative/);
    await expect(preview(ex, [input(ex, { shares: "15", average_price: "0" })])).rejects.toThrow(/zero_cost_reason/);
    const batch = await preview(ex, [input(ex, { shares: "15", average_price: "0", zero_cost_reason: "Verified zero acquisition cost" })]);
    expect(batch.changes[0].warnings).toHaveLength(2);
  });
  it("does not permit a linked/other user to export, preview or confirm", async () => {
    const ex = await exportRows(); const batch = await preview(ex, [input(ex, { shares: "15" })]);
    await db.query("select set_config('request.jwt.claim.sub',$1,false)", [other]);
    await expect(exportRows()).rejects.toThrow(/Account not found/);
    await expect(preview(ex, [input(ex)])).rejects.toThrow(/unavailable/);
    await expect(confirm(batch)).rejects.toThrow(/not found/);
  });
  it("rejects stale exports and stale confirmation", async () => {
    const ex = await exportRows(); const batch = await preview(ex, [input(ex, { shares: "15" })]);
    await db.query("update stock_holdings set cost_basis_per_share=120 where id=$1", [stock]);
    await expect(confirm(batch, batch.changes[0].warnings)).rejects.toThrow(/changed after preview/);
    await expect(preview(ex, [input(ex, { shares: "20" })])).rejects.toThrow(/changed since export/);
    expect((await db.query<Obj>("select shares from stock_holdings where id=$1", [stock])).rows[0].shares).toBe("10");
  });
  it("rejects a quote currency change after preview", async () => {
    const ex = await exportRows();
    const batch = await preview(ex, [input(ex, { shares: "15" })]);
    await db.exec("update stock_prices set currency='GBP' where ticker='AAPL'");
    try {
      await expect(confirm(batch, batch.changes[0].warnings)).rejects.toThrow(/currency changed/);
    } finally {
      await db.exec("update stock_prices set currency='USD' where ticker='AAPL'");
    }
  });
  it("rolls back all rows and history when a later change fails", async () => {
    const cash = randomUUID();
    await db.query("insert into cash_holdings(id,account_id,balance,currency) values($1,$2,500,'USD')", [cash, account]);
    const ex = await exportRows();
    const rows = ex.rows.map((r: Obj) => { const rest = Object.fromEntries(Object.entries(r).filter(([key]) => key !== "version")); return { ...rest, action: "update", zero_cost_reason: "", ...(r.kind === "stock" ? { shares: "15" } : { balance: "600" }) }; });
    const batch = await preview(ex, rows);
    await db.query("delete from stock_holdings where id=$1", [stock]);
    await expect(confirm(batch, batch.changes.flatMap((c: Obj) => c.warnings))).rejects.toThrow(/changed/);
    expect((await db.query<Obj>("select balance from cash_holdings where id=$1", [cash])).rows[0].balance).toBe("500");
    expect((await db.query("select * from account_history_events where import_id=$1", [batch.id])).rows).toHaveLength(0);
  });
  it("blocks direct writes to preview and import audit linkage", async () => {
    await db.exec("set role authenticated");
    await expect(db.query("delete from account_csv_imports")).rejects.toThrow(/permission/);
    await expect(db.query("update account_csv_exports set rows='[]'")).rejects.toThrow(/permission/);
    await db.exec("reset role");
  });
  it("rejects expiration and changed stock currency", async () => {
    const ex = await exportRows();
    await expect(preview(ex, [input(ex, { currency: "GBP", shares: "15" })])).rejects.toThrow(/price unit/);
    const batch = await preview(ex, [input(ex, { average_price: "110" })]);
    await db.query("update account_csv_imports set expires_at=now()-interval '1 minute' where id=$1", [batch.id]);
    await expect(confirm(batch)).rejects.toThrow(/expired/);
  });
  it("rejects NULL acknowledgements rather than allowing a SQL unknown to bypass validation", async () => {
    const ex = await exportRows(); const batch = await preview(ex, [input(ex, { shares: "15" })]);
    await expect(db.query("select confirm_account_csv_import($1,array[null]::text[])", [batch.id])).rejects.toThrow(/average price/);
  });
  it("keeps omitted holdings unchanged and reports them", async () => {
    await db.query("insert into cash_holdings(account_id,balance,currency) values($1,500,'USD')", [account]);
    const ex = await exportRows();
    const stockRow = ex.rows.find((r: Obj) => r.kind === "stock");
    const batch = await preview({ ...ex, rows: [stockRow] }, [input({ ...ex, rows: [stockRow] }, { shares: "15" })]);
    expect(batch.omitted_count).toBe(1);
    await confirm(batch, batch.changes[0].warnings);
    expect((await db.query<Obj>("select balance from cash_holdings where account_id=$1", [account])).rows[0].balance).toBe("500");
  });
  it("creates an addition once and blocks duplicate ordinary inserts", async () => {
    await db.query("insert into stock_prices(ticker,price,currency) values('MSFT',400,'USD') on conflict do nothing");
    const ex = await exportRows(); const added = input(ex, { action: "add", row_id: "new-msft", holding_id: "", ticker: "MSFT", shares: "2" });
    const batch = await preview(ex, [added]);
    await confirm(batch, batch.changes[0].warnings);
    await confirm(batch, batch.changes[0].warnings);
    expect((await db.query("select id from stock_holdings where account_id=$1 and ticker='MSFT'", [account])).rows).toHaveLength(1);
    await expect(db.query("insert into stock_holdings(account_id,ticker,shares,cost_basis_per_share) values($1,'MSFT',2,100)", [account])).rejects.toThrow(/already exists/);
  });
  it("calculates decimal snapshots in SQL and rejects a stale refresh", async () => {
    const ex = await exportRows(); const batch = await preview(ex, [input(ex, { shares: "15.00000001" })]);
    await confirm(batch, batch.changes[0].warnings);
    const revision = (await db.query<Obj>("select holdings_revision::text from accounts where id=$1", [account])).rows[0].holdings_revision;
    const valuation = { account_id: account, revision, currency: "USD", rates: {}, prices: { AAPL: { price: "150.00000001", currency: "USD" } } };
    await expect(db.query("select complete_csv_snapshot($1,$2::jsonb)", [batch.id, JSON.stringify([{ ...valuation, revision: "-1" }])])).rejects.toThrow(/changed during/);
    await db.query("select complete_csv_snapshot($1,$2::jsonb)", [batch.id, JSON.stringify([valuation])]);
    expect((await db.query<Obj>("select total_value from account_value_snapshots where account_id=$1", [account])).rows[0].total_value).toBe("2250.00000165");
  });
  it("rejects non-finite prices and preserves pending retry state", async () => {
    const ex = await exportRows(); const batch = await preview(ex, [input(ex, { shares: "15" })]);
    await confirm(batch, batch.changes[0].warnings);
    const revision = (await db.query<Obj>("select holdings_revision::text from accounts where id=$1", [account])).rows[0].holdings_revision;
    await expect(db.query("select complete_csv_snapshot($1,$2::jsonb)", [batch.id, JSON.stringify([{ account_id: account, revision, currency: "USD", rates: {}, prices: { AAPL: { price: "Infinity", currency: "USD" } } }])])).rejects.toThrow(/unavailable/);
    expect((await db.query<Obj>("select snapshot_pending from account_csv_imports where id=$1", [batch.id])).rows[0].snapshot_pending).toBe(true);
  });
  it("allows owner RPC calls but not owner writes to receipt data", async () => {
    await db.exec("set role authenticated");
    try {
      const ex = await exportRows(); const batch = await preview(ex, [input(ex, { shares: "15" })]);
      await expect(db.query("update account_csv_imports set changes='[]' where id=$1", [batch.id])).rejects.toThrow(/permission/);
      expect((await confirm(batch, batch.changes[0].warnings)).status).toBe("applied");
    } finally { await db.exec("reset role"); }
  });
  it("normal CPF editing is atomic and rejects versions from before an import", async () => {
    const cpf = randomUUID();
    await db.query("insert into accounts(id,user_id,name,type) values($1,$2,'CPF','cpf')", [cpf,user]);
    await db.query("select update_cpf_balances_checked($1,$2::jsonb,'{}')", [cpf,JSON.stringify([{label:"OA",balance:100},{label:"SA",balance:200}])]);
    const versions = await db.query<Obj>("select label,updated_at::text from cash_holdings where account_id=$1", [cpf]);
    const expected = Object.fromEntries(versions.rows.map((r) => [r.label,r.updated_at]));
    await db.query("update cash_holdings set balance=300 where account_id=$1 and label='SA'", [cpf]);
    await expect(db.query("select update_cpf_balances_checked($1,$2::jsonb,$3::jsonb)", [cpf,JSON.stringify([{label:"OA",balance:400},{label:"SA",balance:500}]),JSON.stringify(expected)])).rejects.toThrow(/changed/);
    expect((await db.query<Obj>("select balance from cash_holdings where account_id=$1 and label='OA'",[cpf])).rows[0].balance).toBe("100");
  });
  it("deleting a user removes their private import records", async () => {
    const ex = await exportRows(); const batch = await preview(ex, [input(ex,{shares:"15"})]);
    await confirm(batch,batch.changes[0].warnings);
    await db.query("delete from auth.users where id=$1",[user]);
    expect((await db.query("select id from account_csv_imports where user_id=$1",[user])).rows).toHaveLength(0);
  });
});

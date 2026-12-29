"use server";

import { createHash } from "node:crypto";
import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { getStockPrices } from "@/lib/stock-api";
import { getExchangeRates } from "@/lib/exchange-rates";
import { exportAccountCsv, parseAccountCsv, safeCsvFilename, CSV_FORMAT_ERROR, CSV_MAX_BYTES, type CsvExport, type CsvImport } from "@/lib/account-csv";
import type { AccountWithHoldings } from "@/lib/types";

async function authenticated() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) throw new Error("Please sign in again.");
  return { supabase, user };
}

export async function downloadAccountCsv(ids: string[]) {
  const { supabase, user } = await authenticated();
  if (!ids.length || ids.length > 100) throw new Error("Select 1 to 100 accounts.");
  const { data, error } = await supabase.from("accounts").select("id, stock_holdings(ticker)").eq("user_id", user.id).in("id", ids);
  if (error) throw new Error(error.message);
  if (data?.length !== new Set(ids).size) throw new Error("Account not found.");
  await getStockPrices(data.flatMap((a) => a.stock_holdings.map((h) => h.ticker)));
  const result = await supabase.rpc("create_account_csv_export", { ids });
  if (result.error) throw new Error(result.error.message);
  const exported = result.data as CsvExport;
  return { csv: exportAccountCsv(exported), filename: `track-my-worth-${new Date().toISOString().slice(0, 10)}.csv`, export: exported };
}

export async function previewAccountCsv(form: FormData): Promise<CsvImport> {
  const { supabase, user } = await authenticated();
  const file = form.get("file");
  if (!(file instanceof File) || file.size > CSV_MAX_BYTES) throw new Error("Choose a CSV file up to 2 MB.");
  const filename = safeCsvFilename(file.name);
  const bytes = await file.arrayBuffer();
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error(CSV_FORMAT_ERROR); }
  const rows = parseAccountCsv(text);
  const exportId = rows[0].export_id;
  if (rows.some((row) => row.export_id !== exportId)) throw new Error("Do not mix different exports.");
  const baseline = await supabase.from("account_csv_exports").select("id,expires_at,accounts").eq("id", exportId).eq("user_id", user.id).single();
  if (baseline.error || !baseline.data || new Date(baseline.data.expires_at) <= new Date()) throw new Error("Export expired or unavailable. Download a new template.");
  const allowed = new Set((baseline.data.accounts as CsvExport["accounts"]).map((a) => a.id));
  if (rows.some((r) => !allowed.has(r.account_id))) throw new Error("Account not found in export.");
  // Resolve newly added tickers before database validation of their price units.
  const newTickers = [...new Set(rows.filter((r) => r.kind === "stock" && r.action === "add").map((r) => r.ticker))];
  if (newTickers.length > 25 || newTickers.some((t) => !/^[A-Z0-9.^=-]{1,25}$/.test(t))) throw new Error("Add at most 25 distinct valid stock tickers per upload.");
  await getStockPrices(newTickers);
  const { data, error } = await supabase.rpc("preview_account_csv_import", {
    export_key: exportId, original_filename: filename,
    fingerprint: createHash("sha256").update(new Uint8Array(bytes)).digest("hex"),
    input_rows: rows.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => key !== "template_version" && key !== "export_id"))),
    as_of: form.get("statement_date") || null,
  });
  if (error) throw new Error(error.message);
  revalidatePath("/dashboard/accounts/import");
  return data as CsvImport;
}

export async function refreshCsvSnapshots(batchId: string): Promise<boolean> {
  const { supabase, user } = await authenticated();
  const { data: batch, error } = await supabase.from("account_csv_imports").select("*").eq("id", batchId).eq("user_id", user.id).single();
  if (error || !batch || batch.status !== "applied") throw new Error("Applied import not found.");
  if (!batch.snapshot_pending) return true;
  try {
    const ids = [...new Set((batch as CsvImport).changes.map((c) => c.after.account_id))];
    const [accounts, preferences] = await Promise.all([
      supabase.from("accounts").select("*, cash_holdings(*), stock_holdings(*)").eq("user_id", user.id).in("id", ids),
      supabase.from("user_preferences").select("base_currency").eq("user_id", user.id).maybeSingle(),
    ]);
    if (accounts.error || preferences.error) throw new Error("Could not load current balances.");
    if (accounts.data?.length !== ids.length) throw new Error("An imported account was deleted. No historical values were recreated.");
    const currency = preferences.data?.base_currency ?? "USD";
    const holdings = accounts.data as (AccountWithHoldings & { holdings_revision: number })[];
    const [rates, prices] = await Promise.all([getExchangeRates(currency), getStockPrices(holdings.flatMap((a) => a.stock_holdings.map((h) => h.ticker)))]);
    const validCurrency = (code: string) => code === currency || Number.isFinite(rates[code]) && rates[code] > 0;
    for (const account of holdings) {
      if (account.cash_holdings.some((h) => !validCurrency(h.currency)) || account.stock_holdings.some((h) => {
        const price = prices[h.ticker];
        return Number(h.shares) !== 0 && (!price || !Number.isFinite(price.price) || !validCurrency(price.currency === "GBp" ? "GBP" : price.currency));
      })) throw new Error("Price or exchange rate unavailable. Retry chart refresh later.");
    }
    const result = await supabase.rpc("complete_csv_snapshot", {
      batch_key: batchId, valuations: holdings.map((a) => ({ account_id: a.id, revision: String(a.holdings_revision), currency,
        rates, prices })),
    });
    if (result.error) throw new Error(result.error.message);
    revalidatePath("/dashboard");
    revalidatePath("/dashboard/accounts", "layout");
    return true;
  } catch (e) {
    await supabase.rpc("complete_csv_snapshot", { batch_key: batchId, valuations: [], failure: e instanceof Error ? e.message : "Chart refresh failed." });
    return false;
  }
}

export async function confirmAccountCsv(batchId: string, acknowledgements: string[]): Promise<CsvImport> {
  const { supabase } = await authenticated();
  const { data, error } = await supabase.rpc("confirm_account_csv_import", { batch_key: batchId, acknowledgements });
  if (error) throw new Error(error.message);
  const refreshed = await refreshCsvSnapshots(batchId);
  revalidatePath("/dashboard");
  revalidatePath("/dashboard/accounts", "layout");
  revalidatePath("/dashboard/couple");
  return { ...data, snapshot_pending: !refreshed } as CsvImport;
}

import { after } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { AccountCsvWorkspace } from "@/components/account-csv-workspace";
import { refreshCsvSnapshots } from "@/lib/account-csv-actions";
import type { CsvImport } from "@/lib/account-csv";

export const dynamic = "force-dynamic";

export default async function AccountImportPage({ searchParams }: { searchParams: Promise<{ account?: string }> }) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;
  const [accounts, imports, params] = await Promise.all([
    supabase.from("accounts").select("id,name,type").eq("user_id", user.id).order("name"),
    supabase.from("account_csv_imports").select("*").eq("user_id", user.id).order("created_at", { ascending: false }).limit(30),
    searchParams,
  ]);
  if (accounts.error || imports.error) {
    return <div className="mx-auto max-w-3xl space-y-3 p-6"><h1 className="text-xl font-semibold">Import & export</h1><p role="alert">Account imports are unavailable right now. Please try again later.</p></div>;
  }
  const pending = imports.data?.find((i) => i.snapshot_pending && i.snapshot_attempts < 5);
  if (pending) after(async () => { await refreshCsvSnapshots(pending.id).catch(console.error); });
  return <AccountCsvWorkspace accounts={accounts.data ?? []} imports={(imports.data ?? []) as CsvImport[]}
    initialAccountId={accounts.data?.some((a) => a.id === params.account) ? params.account : undefined} />;
}

"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Download, Upload, CheckCircle2, FileSpreadsheet, ArrowLeft } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { downloadAccountCsv, previewAccountCsv, confirmAccountCsv, refreshCsvSnapshots } from "@/lib/account-csv-actions";
import { CSV_MAX_BYTES, describeCsvChanges, parseAccountCsv, safeCsvFilename, type CsvImport } from "@/lib/account-csv";
import { isStaleServerActionError, STALE_ACTION_MESSAGE } from "@/lib/server-action-errors";

export function AccountCsvWorkspace({ accounts, imports, initialAccountId }: {
  accounts: { id: string; name: string; type: string }[];
  imports: CsvImport[];
  initialAccountId?: string;
}) {
  const router = useRouter();
  const [selected, setSelected] = useState<string[]>(initialAccountId ? [initialAccountId] : accounts.map((a) => a.id));
  const [preview, setPreview] = useState<CsvImport | null>(null);
  const [acknowledged, setAcknowledged] = useState<string[]>([]);
  const [working, setBusy] = useState(false);
  const [needsReload, setNeedsReload] = useState(false);
  const busy = working || needsReload;
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [date, setDate] = useState("");
  const warnings = preview?.changes.flatMap((c) => c.warnings) ?? [];

  async function run(task: () => Promise<void>) {
    if (needsReload) return;
    setBusy(true); setError(""); setNotice("");
    try { await task(); } catch (e) {
      if (isStaleServerActionError(e)) {
        setNeedsReload(true); resetPreview(); setError(STALE_ACTION_MESSAGE);
      } else setError(e instanceof Error ? e.message : "Something went wrong. Please try again.");
    }
    finally { setBusy(false); }
  }
  function resetPreview() { setPreview(null); setAcknowledged([]); }

  return <div className="mx-auto max-w-5xl space-y-6">
    <Link href="/dashboard/accounts" className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft size={16} /> Accounts</Link>
    <div className="app-page-header"><div><p className="text-xs font-semibold uppercase tracking-[0.18em] text-primary">Portfolio tools</p>
      <h1 className="app-page-title mt-2">Import & export</h1><p className="app-page-subtitle">Update your holdings from a CSV, with a review before anything changes.</p></div></div>
    <div className="grid items-start gap-6 md:grid-cols-2">
      <section aria-label="Export accounts" className="min-w-0 space-y-4 rounded-2xl border bg-card p-5 sm:p-6">
        <h2 className="text-lg font-semibold">Export accounts</h2>
        <p className="text-sm text-muted-foreground">Download selected accounts as a CSV file for your records or editing.</p>
        <div className="max-h-48 space-y-2 overflow-y-auto">
          {accounts.map((a) => <label key={a.id} className="flex min-h-10 items-center gap-3 text-sm">
            <input type="checkbox" checked={selected.includes(a.id)} disabled={busy} onChange={(e) => setSelected(e.target.checked ? [...selected, a.id] : selected.filter((id) => id !== a.id))} className="size-4 accent-primary" />
            <span className="min-w-0 break-words">{a.name} <span className="text-muted-foreground">({a.type.toUpperCase()})</span></span>
          </label>)}
          {!accounts.length && <p className="text-sm text-muted-foreground">Create an account first to export a template.</p>}
        </div>
        <Button variant="outline" disabled={busy || !selected.length} onClick={() => run(async () => {
          const result = await downloadAccountCsv(selected);
          const filename = safeCsvFilename(result.filename);
          const url = URL.createObjectURL(new File([result.csv], filename, { type: "text/csv;charset=utf-8" }));
          const anchor = document.createElement("a"); anchor.href = url; anchor.download = filename;
          document.body.appendChild(anchor); anchor.click(); anchor.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          setNotice("CSV downloaded. Keep all IDs and column names unchanged.");
        })}><Download size={16} /> Download CSV</Button>
      </section>
      <section aria-label="Import accounts" className="min-w-0 space-y-4 rounded-2xl border bg-card p-5 sm:p-6">
        <h2 className="text-lg font-semibold">Import accounts</h2>
        <p className="text-sm text-muted-foreground">Upload an edited Track My Worth CSV and review changes before applying them.</p>
        <label className="block space-y-2 text-sm"><span>Edited CSV file</span>
          <Input type="file" accept=".csv,text/csv" disabled={busy} onChange={(e) => { setFile(e.target.files?.[0] ?? null); resetPreview(); }} />
        </label>
        <p className="text-xs text-muted-foreground">UTF-8 CSV, up to 2 MB and 1,000 rows. Missing rows are left unchanged.</p>
        <label className="block space-y-2 text-sm"><span>Statement date <span className="text-muted-foreground">(optional)</span></span>
          <Input type="date" className="[color-scheme:light] dark:[color-scheme:dark]" value={date} disabled={busy} onChange={(e) => { setDate(e.target.value); resetPreview(); }} />
        </label>
        <p className="text-xs text-muted-foreground">This is a reference date. Changes apply to your current holdings.</p>
        <Button disabled={busy || !file} onClick={() => run(async () => {
          resetPreview(); safeCsvFilename(file!.name);
          if (file!.size > CSV_MAX_BYTES) throw new Error("CSV exceeds 2 MB.");
          parseAccountCsv(await file!.text());
          const form = new FormData(); form.set("file", file!); form.set("statement_date", date);
          setPreview(await previewAccountCsv(form)); router.refresh();
        })}><Upload size={16} /> {working ? "Working..." : "Preview changes"}</Button>
      </section>
    </div>

    <details className="rounded-xl border px-4 py-3 text-sm">
      <summary className="cursor-pointer font-medium">CSV editing instructions</summary>
      <div className="mt-3 space-y-3 text-muted-foreground">
        <p>Change balance, label, or currency for cash. For stocks, provide shares and average_price together, in the exported price unit (GBp means pence, GBP means pounds). Do not use market price as average purchase price. An average price of zero requires zero_cost_reason.</p>
        <p>To add a holding, copy a row from the destination account, set action to add, clear holding_id, and use a new row_id such as new-1. Keep that row_id on retries. Cash rows must leave ticker, shares and average_price empty; stock rows must leave label and balance empty. CPF supports OA, SA and MA in SGD.</p>
        <p>Use plain decimals with no thousands separators, at most 8 decimal places. Exports expire after 30 days; previews expire after 24 hours. XLS/XLSX files are not supported yet.</p>
      </div>
    </details>

    {error && <div role="alert" className="space-y-3 rounded-xl border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">
      <p>{error}</p>
      {needsReload && <a className={buttonVariants({ variant: "outline" })} href={initialAccountId ? `/dashboard/accounts/import?account=${encodeURIComponent(initialAccountId)}` : "/dashboard/accounts/import"}>Reload latest version</a>}
    </div>}
    {notice && <p role="status" className="text-sm text-primary">{notice}</p>}

    {preview && <section className="space-y-4 rounded-2xl border bg-card p-5 sm:p-6" aria-label="Import preview">
      <div className="flex flex-wrap items-start justify-between gap-3"><div>
        <h2 className="text-lg font-semibold">{preview.status === "applied" ? "Import receipt" : "Review your changes"}</h2>
        <p className="mt-1 break-all text-sm text-muted-foreground">CSV upload · {preview.filename}</p>
      </div><span className="rounded-full bg-secondary px-3 py-1 text-xs">{preview.changes.length} changes · {preview.unchanged_count} unchanged</span></div>
      <p className="text-xs text-muted-foreground">Amounts below are holding balances and cost basis, not live market valuations. Chart values refresh after confirmation.</p>
      {!!preview.omitted_count && <p className="text-sm text-muted-foreground">{preview.omitted_count} exported holdings were omitted from this file and will be left unchanged.</p>}
      {preview.changes.map((change) => <article key={change.row_id} className="border-t py-4">
        <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="min-w-0 break-words font-medium">{change.after.account_name} / {change.after.ticker || change.after.label || change.after.currency}</h3>
          <span className="text-xs text-muted-foreground">{change.action === "add" ? "New holding" : "Update"}</span></div>
        <dl className="mt-3 space-y-2">
          {describeCsvChanges(change).map((d) => <div key={d.label} className="grid gap-1 text-sm sm:grid-cols-[1fr_2fr]">
            <dt className="text-muted-foreground">{d.label}</dt><dd className="min-w-0 font-mono tabular-nums [overflow-wrap:anywhere] sm:text-right">{d.before} <span className="px-1 text-muted-foreground">→</span> {d.after}</dd>
          </div>)}
        </dl>
        {preview.status !== "applied" && change.warnings.map((warning) => <label key={warning} className="mt-3 flex items-start gap-3 rounded-lg bg-secondary/60 p-3 text-sm">
          <input className="mt-0.5 size-4 shrink-0 accent-primary" type="checkbox" checked={acknowledged.includes(warning)} disabled={busy}
            onChange={(e) => setAcknowledged(e.target.checked ? [...acknowledged, warning] : acknowledged.filter((w) => w !== warning))} />
          <span>{warning.endsWith(":zero_cost") ? `I confirm zero cost basis: ${change.zero_cost_reason}` : `I verified the average purchase price of ${change.after.average_price} ${change.after.currency} for ${change.after.shares} shares${change.before?.average_price === change.after.average_price ? ", including keeping it unchanged" : ""}.`}</span>
        </label>)}
      </article>)}
      {preview.status === "applied" ? <p role="status" className="flex items-center gap-2 text-sm text-primary"><CheckCircle2 size={18} />{preview.snapshot_pending ? "Changes saved; chart refresh pending." : "Changes saved and account charts refreshed."}</p>
        : <Button disabled={busy || !preview.changes.length || warnings.some((w) => !acknowledged.includes(w))} onClick={() => run(async () => {
          setPreview(await confirmAccountCsv(preview.id, acknowledged)); router.refresh();
        })}>{working ? "Applying..." : `Confirm ${preview.changes.length} changes`}</Button>}
    </section>}

    <section className="space-y-3" aria-label="Import history"><h2 className="text-lg font-semibold">Import history</h2>
      {!imports.length && <p className="text-sm text-muted-foreground">Your uploads and confirmed changes will appear here.</p>}
      {imports.map((item) => <div key={item.id} className="flex flex-col gap-3 border-t py-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0"><p className="flex items-start gap-2 text-sm font-medium"><FileSpreadsheet size={16} className="mt-0.5 shrink-0" /><span className="break-all">{item.filename}</span></p>
          <p className="mt-1 text-xs text-muted-foreground">CSV upload · {new Date(item.applied_at ?? item.created_at).toLocaleString()} · {item.changes.length} changes</p>
          {item.statement_date && <p className="text-xs text-muted-foreground">Statement date (user supplied): {item.statement_date}</p>}
          <p className="mt-1 text-xs">{item.status === "applied" ? item.snapshot_pending ? "Applied · chart refresh pending" : "Applied" : new Date(item.expires_at) <= new Date() ? "Preview expired" : "Awaiting confirmation"}</p>
          {item.snapshot_error && <p className="mt-1 text-xs text-muted-foreground">{item.snapshot_error}</p>}
        </div>
        <div className="flex shrink-0 gap-2"><Button size="sm" variant="outline" disabled={busy} onClick={() => { setPreview(item); setAcknowledged([]); setError(""); }}>View details</Button>
          {item.snapshot_pending && <Button size="sm" variant="outline" disabled={busy} onClick={() => run(async () => {
            const ok = await refreshCsvSnapshots(item.id); setNotice(ok ? "Account charts refreshed." : "Changes are saved. Prices are still unavailable; try again later."); router.refresh();
          })}>Retry charts</Button>}
        </div>
      </div>)}
    </section>
  </div>;
}

# Account CSV imports

## Release order

1. Apply `supabase/migrations/20261228172105_account_csv_imports.sql` to the target database before deploying the web/mobile changes. The migration also adds version-checked, atomic CPF editing used by both clients. This migration was applied to the Networth Track production project on 29 December 2026 (Singapore time); do not manually reapply it there.
2. Deploy the web app. No new environment variables or service-role credentials are required.
3. Verify export, preview, confirmation and receipt on a disposable account; refresh that account and confirm its history and daily chart.
4. Ship the corresponding mobile client update to gain stale-CPF-form protection there too. Older clients do not have the new optimistic version check.

The migration has local PostgreSQL engine tests using PGlite. Those tests are isolated from production; they do not verify a deployed Supabase instance or apply migrations remotely.

## Workflow

Open Accounts > Import / export, or use the shortcut on an individual account. Select accounts, download CSV, edit and upload it, then confirm the preview. Every applied holding event records `source=csv_upload`, the displayed original filename, server timestamp, before/after values and a link to the import batch. Filenames are escaped and stripped of control/path characters. No original file bytes are retained. Owner-only receipts retain the normalized changes and fingerprint; deleting the user removes their private import data.

Supported: cash balances/currencies/labels, stock quantities and average cost per share, CPF OA/SA/MA balances in SGD, and explicit new holdings in existing accounts. This release does not import account renames, deletions, settings or historical valuations. XLS/XLSX support is deferred. Independent Export and Import panels include CSV editing instructions. Downloads carry a `.csv` filename and `text/csv` type. Invalid file extensions, changed template columns/versions, delimiters, or malformed rows are rejected with a wrong-format message before preview; the server also validates every upload.

## Template v1

Columns: `template_version,export_id,action,row_id,account_id,holding_id,account_name,account_type,kind,label,ticker,currency,balance,shares,average_price,zero_cost_reason`.

- Preserve exported identities, account names/types, and tickers/price units on existing stock rows. IDs and original values are verified against a server-held baseline.
- For new rows use `action=add`, a stable unique `row_id` (for example `new-1`), and an empty `holding_id`. Reuse that row ID on retries. Select the destination account in the export first.
- Empty accounts get starter rows. Fill their values (and currency/ticker as applicable) before uploading, or omit unwanted starter rows.
- Stock rows require both shares and average price. A quantity change requires acknowledgement of the supplied average, even if it is unchanged. A zero average with positive shares requires a reason and a separate acknowledgement. Price-only corrections are allowed. Zero shares keep the position rather than deleting it.
- Cost basis is distinct from market price. Quote units are shown explicitly: GBp is pence and GBP is pounds. Unsupported/missing quote units block changed stock rows. No acquisition price is inferred from trade activity.
- Plain decimal numbers only: up to 15 integer digits and 8 fractional digits. Financial updates are stored as decimal strings/numerics, with no binary-float round-trip. Preview total cost is computed using integer arithmetic.
- Missing rows are left unchanged and counted in the preview. Blank balances/prices are invalid, not zero. Unchanged rows do not generate audit events.
- UTF-8 CSV up to 2 MB/1,000 rows, maximum 25 new tickers per upload. Headers must exactly match the template (order may change). File fields are bounded, formulas are not evaluated, and exported spreadsheet-active text is escaped.
- Exports expire in 30 days; immutable previews expire in 24 hours. Creating another export purges that owner's expired unconfirmed previews and unreferenced expired baselines. Applied receipts persist until user-data deletion.

## Consistency and recovery

The database authenticates ownership again at confirmation and checks all original holding versions while locked. Holdings, detailed history, applied status and the pending chart-refresh marker commit together. Repeated confirmation returns the existing receipt. Ordinary holding insert/update paths share identity locks to prevent new duplicate positions; existing duplicate holdings can still have their values edited. Web editors pass the version loaded when their dialog opens, and CPF updates are atomic.

The durable `snapshot_pending` marker is processed immediately after confirmation. Failures leave the saved holdings and immutable receipt intact. Opening Import / export retries one pending batch (up to five automatic attempts); Retry charts allows an explicit retry. This release does not install an unattended cron worker. Missing quotes/rates never silently become zero or a 1:1 conversion. Snapshot values are computed using database decimal arithmetic from current holdings and supplied quotes/rates, with an account revision check. GBp quotes are converted to GBP for FX. Snapshot dates use UTC. The current day's snapshot can be refreshed by later app activity; import history retains the original values separately.

If an import reports a conflict, refresh/export current holdings and review again. The optional statement date is user-supplied context and does not backdate changes. If an affected account has since been deleted, chart refresh reports that fact instead of recreating it.

## Verification

If an old open tab reports `Server Action ... was not found on the server`, reload the page or open `/dashboard/accounts/import` in a new browser tab. This is a deployment-version mismatch, not a CSV or account-ownership failure. The workspace recognises this error and offers a full-page reload while blocking further actions; it never automatically retries an import. Select the local file again after reload and check Import history before confirming. Already-open pages from before this recovery UI was deployed still require a manual refresh. Do not clear site storage or change database permissions for this error.

`npx vitest run lib/account-csv.test.ts lib/account-csv-db.test.ts components/account-csv-workspace.test.tsx`

Database tests exercise ownership, direct-write denial, rollback, missing average price, required acknowledgements (including SQL NULL bypass attempts), stale exports/previews, duplicate additions, exact decimal snapshots, invalid prices, CPF conflicts and user deletion. Run `npm run build`, `npm run mobile:typecheck`, and the existing web/mobile tests before release. Browser layout checks can use fixture data without touching production balances; a staging smoke test is still required after applying the migration.

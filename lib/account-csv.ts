export const CSV_MAX_BYTES = 2 * 1024 * 1024;
export const CSV_MAX_ROWS = 1000;
export const CSV_FORMAT_ERROR = "Wrong CSV format. Upload a Track My Worth .csv export with its original columns and template version. Save it as comma-separated UTF-8 CSV, not XLS/XLSX.";
export const CSV_COLUMNS = [
  "template_version", "export_id", "action", "row_id", "account_id", "holding_id",
  "account_name", "account_type", "kind", "label", "ticker", "currency",
  "balance", "shares", "average_price", "zero_cost_reason",
] as const;
export type CsvRow = Record<(typeof CSV_COLUMNS)[number], string>;
export type HoldingRow = Omit<CsvRow, "template_version" | "export_id" | "action" | "zero_cost_reason"> & {
  version?: string;
  total_cost?: string;
};
export interface CsvExport {
  id: string;
  accounts: { id: string; name: string; type: string; revision: string }[];
  rows: HoldingRow[];
}
export interface CsvChange {
  row_id: string;
  action: "add" | "update";
  before: HoldingRow | null;
  after: HoldingRow;
  warnings: string[];
  zero_cost_reason: string;
}
export interface CsvImport {
  id: string;
  filename: string;
  changes: CsvChange[];
  unchanged_count: number;
  omitted_count?: number;
  status: "preview" | "applied";
  created_at: string;
  expires_at: string;
  applied_at: string | null;
  statement_date: string | null;
  snapshot_pending: boolean;
  snapshot_error: string | null;
}

export function canonicalDecimal(input: string): string {
  if (!/^-?\d{1,15}(\.\d{1,8})?$/.test(input)) {
    throw new Error("Use plain decimal numbers: up to 15 integer digits and 8 decimal places. No commas, symbols or formulas.");
  }
  const negative = input.startsWith("-");
  const [whole, fraction = ""] = input.replace(/^-/, "").split(".");
  const result = whole.replace(/^0+(?=\d)/, "") + (fraction.replace(/0+$/, "") ? `.${fraction.replace(/0+$/, "")}` : "");
  return negative && result !== "0" ? `-${result}` : result;
}

export function totalCost(shares: string, average: string): string {
  const a = canonicalDecimal(shares);
  const b = canonicalDecimal(average);
  const scale = (a.split(".")[1]?.length ?? 0) + (b.split(".")[1]?.length ?? 0);
  const product = BigInt(a.replace(".", "")) * BigInt(b.replace(".", ""));
  const digits = product.toString().padStart(scale + 1, "0");
  return scale ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}`.replace(/\.?0+$/, "") : digits;
}

function spreadsheetSafe(value: string) {
  return /^[\s]*[=+@-]|^[\t\r\n']/.test(value) ? `'${value}` : value;
}

export function exportAccountCsv(data: CsvExport): string {
  const rows = data.rows.map((row) => ({
    ...row, template_version: "1", export_id: data.id, action: "update", zero_cost_reason: "",
  }));
  for (const account of data.accounts.filter((a) => !data.rows.some((r) => r.account_id === a.id))) {
    for (const label of account.type === "cpf" ? ["OA", "SA", "MA"] : [""]) {
      rows.push({ template_version: "1", export_id: data.id, action: "add", zero_cost_reason: "",
        row_id: `new-${account.id}${label}`, account_id: account.id, holding_id: "", account_name: account.name,
        account_type: account.type, kind: account.type === "investment" ? "stock" : "cash", label,
        ticker: "", currency: account.type === "cpf" ? "SGD" : "", balance: "", shares: "", average_price: "" });
    }
  }
  const encode = (value: string) => `"${value.replaceAll('"', '""')}"`;
  return "\uFEFF" + [CSV_COLUMNS.join(","), ...rows.map((row) => CSV_COLUMNS.map((key) => {
    const value = String(row[key] ?? "");
    return encode(["account_name", "label", "zero_cost_reason"].includes(key) ? spreadsheetSafe(value) : value);
  }).join(","))].join("\r\n") + "\r\n";
}

export function safeCsvFilename(name: string): string {
  const safe = name.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069/\\]/g, "_").slice(0, 180);
  if (!/\.csv$/i.test(safe)) throw new Error(CSV_FORMAT_ERROR);
  return safe;
}

// Strict RFC-style quoting: no guessing delimiters or silently dropping columns.
export function parseAccountCsv(text: string): CsvRow[] {
  if (new TextEncoder().encode(text).length > CSV_MAX_BYTES) throw new Error("CSV exceeds 2 MB.");
  text = text.replace(/^\uFEFF/, "");
  if (/[\u0000\ufffd]/.test(text)) throw new Error(CSV_FORMAT_ERROR);
  const records: string[][] = [];
  let row: string[] = [], field = "", quoted = false, closed = false;
  const pushField = () => { row.push(field); field = ""; closed = false; if (row.length > CSV_COLUMNS.length) throw new Error(`${CSV_FORMAT_ERROR} Too many columns.`); };
  const pushRow = () => { pushField(); records.push(row); row = []; if (records.length > CSV_MAX_ROWS + 1) throw new Error("CSV exceeds 1000 rows."); };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') { quoted = false; closed = true; }
      else field += c;
    } else if (c === ",") pushField();
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; pushRow(); }
    else if (c === '"' && !field && !closed) quoted = true;
    else { if (closed || c === '"') throw new Error(`${CSV_FORMAT_ERROR} Malformed CSV quoting.`); field += c; }
    if (field.length > 500) throw new Error("A CSV field exceeds 500 characters.");
  }
  if (quoted) throw new Error(`${CSV_FORMAT_ERROR} Unclosed CSV quote.`);
  if (field || row.length || closed) pushRow();
  const headers = records.shift();
  if (!headers || headers.length !== CSV_COLUMNS.length || new Set(headers).size !== headers.length || CSV_COLUMNS.some((k) => !headers.includes(k))) {
    throw new Error(CSV_FORMAT_ERROR);
  }
  if (!records.length) throw new Error("CSV has no holding rows. Add rows using the template instructions.");
  const seen = new Set<string>();
  return records.map((cells, index) => {
    try {
      if (cells.length !== headers.length) throw new Error(`${CSV_FORMAT_ERROR} Column count does not match the header.`);
      const row = Object.fromEntries(headers.map((h, i) => [h, cells[i]])) as CsvRow;
      for (const key of ["account_name", "label", "zero_cost_reason"] as const) {
        if (/^'[\s]*[=+@-]|^''|^'[\t\r\n]/.test(row[key])) row[key] = row[key].slice(1);
      }
      if (row.template_version !== "1") throw new Error(`${CSV_FORMAT_ERROR} Unsupported template version.`);
      if (!/^[a-f\d-]{36}$/i.test(row.export_id) || !/^[a-f\d-]{36}$/i.test(row.account_id)) throw new Error("Keep the original IDs.");
      if (!/^[\w-]{1,64}$/.test(row.row_id) || seen.has(row.row_id)) throw new Error("Use a unique row_id for each row.");
      seen.add(row.row_id);
      if (!["update", "add"].includes(row.action) || !["cash", "stock"].includes(row.kind)) throw new Error("Invalid action or kind.");
      if (row.action === "add" && row.holding_id) throw new Error("Leave holding_id empty for additions.");
      if (row.kind === "stock") {
        row.shares = canonicalDecimal(row.shares);
        row.average_price = canonicalDecimal(row.average_price);
        if (row.shares.startsWith("-") || row.average_price.startsWith("-")) throw new Error("Shares and average price cannot be negative.");
      } else row.balance = canonicalDecimal(row.balance);
      return row;
    } catch (e) { throw new Error(`Row ${index + 2}: ${(e as Error).message}`); }
  });
}

export function describeCsvChanges(change: CsvChange): { label: string; before: string; after: string }[] {
  const fields = change.after.kind === "stock"
    ? [["shares", "Shares"], ["average_price", `Average price (${change.after.currency})`]]
    : [["balance", "Balance"], ["currency", "Currency"], ["label", "Label"]];
  const result = fields.filter(([key]) => change.after.kind === "stock" || change.before?.[key as keyof HoldingRow] !== change.after[key as keyof HoldingRow])
    .map(([key, label]) => ({ label, before: change.before?.[key as keyof HoldingRow] || "-", after: change.after[key as keyof HoldingRow] || "-" }));
  if (change.after.kind === "stock") result.push({ label: `Total cost basis (${change.after.currency})`,
    before: change.before ? totalCost(change.before.shares, change.before.average_price) : "-",
    after: totalCost(change.after.shares, change.after.average_price) });
  return result;
}

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AccountCsvWorkspace } from "./account-csv-workspace";
import { confirmAccountCsv, previewAccountCsv, downloadAccountCsv } from "@/lib/account-csv-actions";
import { CSV_FORMAT_ERROR, exportAccountCsv, type CsvImport } from "@/lib/account-csv";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/lib/account-csv-actions", () => ({ downloadAccountCsv: vi.fn(), previewAccountCsv: vi.fn(), confirmAccountCsv: vi.fn(), refreshCsvSnapshots: vi.fn() }));
const row = { row_id: "r1", holding_id: "h1", account_id: "a1", account_name: "Brokerage", account_type: "investment", kind: "stock", label: "", ticker: "AAPL", currency: "USD", balance: "", shares: "10", average_price: "100" };
const batch: CsvImport = { id: "batch", filename: "december.csv", status: "preview", unchanged_count: 2,
  created_at: "2026-12-28T01:00:00Z", applied_at: null, expires_at: "2099-01-01T00:00:00Z", statement_date: null, snapshot_pending: false, snapshot_error: null,
  changes: [{ row_id: "r1", action: "update", before: row, after: { ...row, shares: "15" }, warnings: ["r1:average_price"], zero_cost_reason: "" }] };
beforeEach(() => vi.clearAllMocks());
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const id = "11111111-1111-4111-8111-111111111111";
const validCsv = exportAccountCsv({ id, accounts: [], rows: [{ ...row, row_id: id, holding_id: id, account_id: id }] });
function uploadFile(content: string, name = "accounts.csv", type = "text/csv") {
  const file = new File([content], name, { type });
  // jsdom File lacks Blob.text; use the supplied bytes, without mocking validation.
  Object.defineProperty(file, "text", { value: async () => content });
  return file;
}
describe("CSV import workspace", () => {
  it("offers a full-page reload when an export uses an outdated action, without retrying", async () => {
    const user = userEvent.setup();
    vi.mocked(downloadAccountCsv).mockRejectedValueOnce(new Error('Server Action "old-id" was not found on the server.'));
    render(<AccountCsvWorkspace accounts={[{ id, name: "Brokerage", type: "investment" }]} imports={[]} initialAccountId={id} />);
    await user.click(screen.getByRole("button", { name: "Download CSV" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("older app version");
    expect(screen.getByRole("link", { name: "Reload latest version" })).toHaveAttribute("href", `/dashboard/accounts/import?account=${id}`);
    expect(screen.getByRole("alert")).not.toHaveTextContent("old-id");
    expect(screen.getByRole("button", { name: "Download CSV" })).toBeDisabled();
    expect(downloadAccountCsv).toHaveBeenCalledTimes(1);
  });
  it("clears stale confirmation and never replays a financial update automatically", async () => {
    const user = userEvent.setup();
    vi.mocked(confirmAccountCsv).mockRejectedValueOnce(new Error('Failed to find Server Action "old-confirm".'));
    render(<AccountCsvWorkspace accounts={[]} imports={[batch]} />);
    await user.click(screen.getByRole("button", { name: "View details" }));
    await user.click(screen.getByRole("checkbox", { name: /I verified the average purchase price/ }));
    await user.click(screen.getByRole("button", { name: "Confirm 1 changes" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("review Import history");
    expect(screen.queryByRole("region", { name: "Import preview" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "View details" })).toBeDisabled();
    expect(confirmAccountCsv).toHaveBeenCalledTimes(1);
  });
  it("shows independent import/export panels without step numbers or ChatGPT content", () => {
    render(<AccountCsvWorkspace accounts={[]} imports={[]} />);
    expect(screen.getByRole("region", { name: "Export accounts" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Import accounts" })).toBeInTheDocument();
    expect(screen.queryByText(/ChatGPT/)).not.toBeInTheDocument();
    expect(screen.getAllByRole("heading").every((h) => !/^\d\./.test(h.textContent ?? ""))).toBe(true);
  });
  it("downloads a named CSV file with the correct MIME type", async () => {
    const user = userEvent.setup();
    const createObjectURL = vi.fn<(file: Blob) => string>(() => "blob:csv-download");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
    let downloadedName = "";
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloadedName = this.download;
      expect(this.isConnected).toBe(true);
      expect(this.href).toBe("blob:csv-download");
    });
    vi.mocked(downloadAccountCsv).mockResolvedValue({ csv: validCsv, filename: "track-my-worth-2026-12-29.csv", export: { id, accounts: [], rows: [] } });
    render(<AccountCsvWorkspace accounts={[{ id, name: "Brokerage", type: "investment" }]} imports={[]} />);
    await user.click(screen.getByRole("button", { name: "Download CSV" }));
    expect(downloadedName).toBe("track-my-worth-2026-12-29.csv");
    const file = createObjectURL.mock.calls[0][0] as File;
    expect(file).toBeInstanceOf(File);
    expect(file.name).toBe(downloadedName);
    expect(file.type).toBe("text/csv;charset=utf-8");
    expect(screen.getByRole("status")).toHaveTextContent("CSV downloaded");
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith("blob:csv-download"), { timeout: 2000 });
  });
  it.each([
    ["changed headers", validCsv.replace("average_price", "purchase_price"), "accounts.csv"],
    ["wrong delimiter", validCsv.replaceAll(",", ";"), "accounts.csv"],
    ["wrong extension", validCsv, "accounts.xlsx"],
  ])("rejects %s with a visible wrong-format error without submitting", async (_, content, name) => {
    const user = userEvent.setup({ applyAccept: false });
    render(<AccountCsvWorkspace accounts={[]} imports={[batch]} />);
    await user.click(screen.getByRole("button", { name: "View details" }));
    await user.upload(screen.getByLabelText("Edited CSV file"), uploadFile(content, name));
    await user.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(CSV_FORMAT_ERROR);
    expect(previewAccountCsv).not.toHaveBeenCalled();
    expect(screen.queryByRole("region", { name: "Import preview" })).not.toBeInTheDocument();
  });
  it("requires acknowledgement of retained average price before confirmation", async () => {
    const user = userEvent.setup();
    render(<AccountCsvWorkspace accounts={[{ id: "a1", name: "Brokerage", type: "investment" }]} imports={[batch]} />);
    await user.click(screen.getByRole("button", { name: "View details" }));
    expect(screen.getByText(/CSV upload · december.csv/)).toBeInTheDocument();
    expect(screen.getByText("Total cost basis (USD)")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm 1 changes" })).toBeDisabled();
    await user.click(screen.getByRole("checkbox", { name: /I verified the average purchase price/ }));
    vi.mocked(confirmAccountCsv).mockResolvedValue({ ...batch, status: "applied", snapshot_pending: true });
    await user.click(screen.getByRole("button", { name: "Confirm 1 changes" }));
    expect(confirmAccountCsv).toHaveBeenCalledWith("batch", ["r1:average_price"]);
    expect(await screen.findByText("Changes saved; chart refresh pending.")).toBeInTheDocument();
  });
  it("clears the old preview when selecting a different file and surfaces errors", async () => {
    const user = userEvent.setup();
    render(<AccountCsvWorkspace accounts={[]} imports={[batch]} />);
    await user.click(screen.getByRole("button", { name: "View details" }));
    await user.upload(screen.getByLabelText("Edited CSV file"), uploadFile(validCsv));
    expect(screen.queryByRole("button", { name: "Confirm 1 changes" })).not.toBeInTheDocument();
    vi.mocked(previewAccountCsv).mockRejectedValue(new Error("Row 2: average price is required"));
    await user.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("average price is required");
    expect(screen.queryByRole("link", { name: "Reload latest version" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preview changes" })).toBeEnabled();
  });
});

import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AccountCsvWorkspace } from "./account-csv-workspace";
import { confirmAccountCsv, previewAccountCsv } from "@/lib/account-csv-actions";
import type { CsvImport } from "@/lib/account-csv";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/lib/account-csv-actions", () => ({ downloadAccountCsv: vi.fn(), previewAccountCsv: vi.fn(), confirmAccountCsv: vi.fn(), refreshCsvSnapshots: vi.fn() }));
const row = { row_id: "r1", holding_id: "h1", account_id: "a1", account_name: "Brokerage", account_type: "investment", kind: "stock", label: "", ticker: "AAPL", currency: "USD", balance: "", shares: "10", average_price: "100" };
const batch: CsvImport = { id: "batch", filename: "december.csv", status: "preview", unchanged_count: 2,
  created_at: "2026-12-28T01:00:00Z", applied_at: null, expires_at: "2099-01-01T00:00:00Z", statement_date: null, snapshot_pending: false, snapshot_error: null,
  changes: [{ row_id: "r1", action: "update", before: row, after: { ...row, shares: "15" }, warnings: ["r1:average_price"], zero_cost_reason: "" }] };
beforeEach(() => vi.clearAllMocks());
describe("CSV import workspace", () => {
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
    await user.upload(screen.getByLabelText("Edited CSV file"), new File(["bad"], "bad.csv", { type: "text/csv" }));
    expect(screen.queryByRole("button", { name: "Confirm 1 changes" })).not.toBeInTheDocument();
    vi.mocked(previewAccountCsv).mockRejectedValue(new Error("Row 2: average price is required"));
    await user.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("average price is required");
  });
});

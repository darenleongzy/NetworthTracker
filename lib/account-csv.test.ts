import { describe, expect, it } from "vitest";
import { canonicalDecimal, exportAccountCsv, parseAccountCsv, totalCost, safeCsvFilename, type CsvExport } from "./account-csv";

const id = "11111111-1111-4111-8111-111111111111";
const fixture: CsvExport = { id, accounts: [{ id, name: "Brokerage", type: "investment", revision: "0" }], rows: [{
  row_id: id, account_id: id, holding_id: id, account_name: 'Brokerage, "main"', account_type: "investment", kind: "stock",
  label: "", ticker: "AAPL", currency: "USD", shares: "10", average_price: "123.45", balance: "",
}] };
describe("account CSV contract", () => {
  it("round trips commas and quoted names with BOM and CRLF", () => {
    expect(parseAccountCsv(exportAccountCsv(fixture))[0]).toMatchObject(fixture.rows[0]);
  });
  it("preserves fractional quantity and large decimal cost exactly", () => {
    expect(totalCost("0.00000001", "0.00000001")).toBe("0.0000000000000001");
    expect(totalCost("123456789012345", "100.50")).toBe("12407407295740672.5");
    expect(canonicalDecimal("0001.2300")).toBe("1.23");
    expect(totalCost("10", "100.00")).toBe("1000");
  });
  it("requires average price rather than silently keeping the old value", () => {
    const csv = exportAccountCsv({ ...fixture, rows: [{ ...fixture.rows[0], shares: "15", average_price: "" }] });
    expect(() => parseAccountCsv(csv)).toThrow(/Row 2/);
  });
  it.each(["1,000", "1e5", "NaN", "Infinity", "=SUM(1)", "0.123456789"])("rejects ambiguous number %s", (n) => {
    expect(() => canonicalDecimal(n)).toThrow();
  });
  it("rejects duplicate rows and unknown headers", () => {
    expect(() => parseAccountCsv(exportAccountCsv({ ...fixture, rows: [...fixture.rows, ...fixture.rows] }))).toThrow(/unique row_id/);
    expect(() => parseAccountCsv(exportAccountCsv(fixture).replace("average_price", "purchase_price"))).toThrow(/columns/);
  });
  it("protects spreadsheet-active text on export", () => {
    const csv = exportAccountCsv({ ...fixture, rows: [{ ...fixture.rows[0], account_name: "=HYPERLINK(1)" }] });
    expect(csv).toContain("'=HYPERLINK(1)");
    expect(parseAccountCsv(csv)[0].account_name).toBe("=HYPERLINK(1)");
  });
  it("rejects malformed quoting, excessive fields and non CSV uploads", () => {
    expect(() => parseAccountCsv('"unfinished')).toThrow(/Unclosed/);
    expect(() => parseAccountCsv('"' + 'x'.repeat(501))).toThrow(/500/);
    expect(() => safeCsvFilename("statement.xlsx")).toThrow(/csv/);
    expect(safeCsvFilename("../statement\u202e.csv")).toBe(".._statement_.csv");
  });
});

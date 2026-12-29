import { describe, expect, it } from "vitest";
import { CSV_COLUMNS, CSV_FORMAT_ERROR, canonicalDecimal, exportAccountCsv, parseAccountCsv, totalCost, safeCsvFilename, type CsvExport } from "./account-csv";

const id = "11111111-1111-4111-8111-111111111111";
const fixture: CsvExport = { id, accounts: [{ id, name: "Brokerage", type: "investment", revision: "0" }], rows: [{
  row_id: id, account_id: id, holding_id: id, account_name: 'Brokerage, "main"', account_type: "investment", kind: "stock",
  label: "", ticker: "AAPL", currency: "USD", shares: "10", average_price: "123.45", balance: "",
}] };
describe("account CSV contract", () => {
  it.each([
    ["renamed header", (csv: string) => csv.replace("average_price", "price")],
    ["missing header", (csv: string) => csv.replace("average_price,", "")],
    ["extra header", (csv: string) => csv.replace("template_version,", "extra,template_version,")],
    ["duplicate header", (csv: string) => csv.replace("average_price", "shares")],
    ["semicolon delimiter", (csv: string) => csv.replaceAll(",", ";")],
    ["tab delimiter", (csv: string) => csv.replaceAll(",", "\t")],
    ["unsupported template", (csv: string) => csv.replace('"1",', '"2",')],
    ["missing row cell", (csv: string) => csv.replace(/,""\r\n$/, "\r\n")],
    ["extra row cell", (csv: string) => csv.replace(/\r\n$/, ',"extra"\r\n')],
    ["renamed spreadsheet binary", () => "PK\u0000workbook.xlsx"],
  ])("rejects %s with actionable format guidance", (_, alter) => {
    expect(() => parseAccountCsv(alter(exportAccountCsv(fixture)))).toThrow(CSV_FORMAT_ERROR);
  });
  it.each(["statement.xlsx", "statement.xls", "statement.csv.txt", "statement"])("rejects wrong file type %s", (name) => {
    expect(() => safeCsvFilename(name)).toThrow(CSV_FORMAT_ERROR);
  });
  it("accepts reordered known columns and an uppercase CSV extension", () => {
    const parsed = parseAccountCsv(exportAccountCsv(fixture))[0];
    const columns = [...CSV_COLUMNS].reverse();
    const csv = columns.join(",") + "\n" + columns.map((key) => JSON.stringify(parsed[key]).replaceAll('\\"', '""')).join(",");
    expect(parseAccountCsv(csv)[0]).toEqual(parsed);
    expect(safeCsvFilename("statement.CSV")).toBe("statement.CSV");
  });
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

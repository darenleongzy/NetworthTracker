import { describe, expect, it } from "vitest";
import { isStaleServerActionError } from "./server-action-errors";

describe("stale server actions", () => {
  it.each([
    'Server Action "40c728f133d64c78d0f1381a5ea5d4c1b2a0309d76" was not found on the server.',
    'Failed to find Server Action "abc". This request might be from an older or newer deployment.',
  ])("recognises Next.js deployment mismatch: %s", (message) => {
    expect(isStaleServerActionError(new Error(message))).toBe(true);
  });
  it.each(["Account not found", "Not authenticated", "Wrong CSV format", "Failed to fetch", "Server Action failed"])("does not misclassify %s", (message) => {
    expect(isStaleServerActionError(new Error(message))).toBe(false);
  });
  it("ignores unknown thrown values", () => {
    expect(isStaleServerActionError(null)).toBe(false);
    expect(isStaleServerActionError({})).toBe(false);
  });
});

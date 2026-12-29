// Next.js rejects action IDs from an older deployment before running the action.
export function isStaleServerActionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /Server Action\s+["'][^"']+["']\s+was not found on the server/i.test(error.message)
    || /Failed to find Server Action\s+["'][^"']+["']/i.test(error.message);
}

export const STALE_ACTION_MESSAGE = "This page is from an older app version. Reload the latest version, then try again. If you were uploading a file, select it again and review Import history before confirming any changes.";

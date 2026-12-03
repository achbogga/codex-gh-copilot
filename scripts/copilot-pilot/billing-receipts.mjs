import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const billingReceiptFile = join(
  homedir(), ".local", "state", "cxf-control", "billing", "receipts.jsonl",
);

export function nativeThreadId(value) {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value)
    ? value
    : undefined;
}

export function saveBillingReceipt(file, threadId, responseId, nano, diagnose) {
  if (
    !file ||
    !nativeThreadId(threadId) ||
    typeof responseId !== "string" ||
    !responseId ||
    !Number.isSafeInteger(nano) ||
    nano < 0
  )
    return;
  // Match the canonical Codex token usage record without persisting raw IDs.
  const id = createHash("sha256").update(`${threadId}:${responseId}`).digest("hex");
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    appendFileSync(file, JSON.stringify({ id, nano }) + "\n", { mode: 0o600 });
  } catch {
    diagnose({ code: "COPILOT_BILLING_RECEIPT_WRITE_FAILED", stage: "billing" });
  }
}

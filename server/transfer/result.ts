import { formatTemplate, type GTransferResult } from "../../shared/g-transfer.ts";
import type { TransferTexts } from "./types.ts";

export function transferRejectionText(code: string, texts: TransferTexts): string {
  const table: Record<string, string> = texts;
  return table["err" + code] ?? texts.transferFailed;
}

export function transferResultText(result: GTransferResult, target: string | null, texts: TransferTexts): string {
  switch (result.status) {
    case "confirmed": return formatTemplate(texts.transferSent, { target: target ?? "" });
    case "queued": return texts.transferQueued;
    case "uncertain": return texts.transferUncertain;
    case "rejected": return transferRejectionText(result.code, texts);
  }
}

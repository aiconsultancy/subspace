import { ProgressBar } from "@/components/patterns/ProgressBar.tsx";
import { Button } from "@/components/ui/button.tsx";
import { writeProblem } from "@/lib/api/messages.ts";
import { formatFileSize } from "@/lib/files/file-kind.ts";

import type { UploadEntry } from "./upload-entry.ts";

export interface UploadListProps {
  readonly entries: readonly UploadEntry[];
  /** The list's accessible name, such as "Files being added". */
  readonly label: string;
  /** Allow cancelling active transfers. Waiting files are always removable. */
  readonly cancellable?: boolean;
  /** Cancels an attachment or removes a chosen, refused or failed file. */
  readonly onDismiss: (id: number) => void;
  /** Sends a failed file again, where that may work. */
  readonly onRetry?: ((id: number) => void) | undefined;
  /** The files can no longer change (they are being handed over). */
  readonly disabled?: boolean | undefined;
}

/** Why a file was refused or failed, or null while it is fine. */
function problemOf(entry: UploadEntry) {
  if (entry.state === "refused") return entry.refusal;

  return entry.state === "failed" ? writeProblem(entry.error, "file") : null;
}

/**
 * Files on their way to an issue: chosen ones with Remove, ones being sent
 * with their progress, and refused or failed ones with why, Retry where it
 * may help, and Dismiss.
 */
export function UploadList({
  entries,
  label,
  onDismiss,
  onRetry,
  disabled = false,
  cancellable = false,
}: UploadListProps) {
  if (entries.length === 0) return null;

  return (
    <ul aria-label={label} aria-live="polite" className="flex flex-col">
      {entries.map((entry) => {
        const problem = problemOf(entry);
        const pending = entry.state === "queued" || entry.state === "sending";
        const removeLabel = entry.state === "chosen" ? "Remove" : "Dismiss";
        const action = pending ? "Cancel" : removeLabel;

        return (
          <li
            key={entry.id}
            className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line py-2 first:border-t-0"
          >
            <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-strong">
              {entry.name}
            </span>
            <span className="text-xs text-muted-foreground">
              {formatFileSize(entry.size)}
            </span>
            {entry.state === "queued" ? (
              <span className="text-xs text-muted-foreground">Queued</span>
            ) : null}
            {entry.state === "sending" ? (
              <ProgressBar
                done={entry.percent}
                total={100}
                label={`Adding ${entry.name}`}
                valueText={`${entry.percent}% sent`}
                size="md"
                caption="percent"
              />
            ) : null}
            {entry.state === "failed" && entry.canRetry && onRetry ? (
              <Button
                type="button"
                disabled={disabled}
                variant="ghost"
                size="xs"
                aria-label={`Retry ${entry.name}`}
                onClick={() => {
                  onRetry(entry.id);
                }}
              >
                Retry
              </Button>
            ) : null}
            {entry.state === "sending" && !cancellable ? null : (
              <Button
                type="button"
                disabled={disabled}
                variant="ghost"
                size="xs"
                aria-label={`${action} ${entry.name}`}
                onClick={() => {
                  onDismiss(entry.id);
                }}
              >
                {action}
              </Button>
            )}
            {problem === null ? null : (
              <p className="w-full text-[13px] text-danger">{problem}</p>
            )}
          </li>
        );
      })}
    </ul>
  );
}

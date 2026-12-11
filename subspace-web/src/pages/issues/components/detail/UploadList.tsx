import { ProgressBar } from "@/components/patterns/ProgressBar.tsx";
import { Button } from "@/components/ui/button.tsx";
import { formatFileSize } from "@/lib/files/file-kind.ts";

import type { UploadEntry } from "./use-attachment-uploads.ts";

export interface UploadListProps {
  readonly entries: readonly UploadEntry[];
  readonly onDismiss: (id: number) => void;
}

/** The files being added, each with its progress, or why it was not added. */
export function UploadList({ entries, onDismiss }: UploadListProps) {
  if (entries.length === 0) return null;

  return (
    <ul
      aria-label="Files being added"
      aria-live="polite"
      className="flex flex-col"
    >
      {entries.map((entry) => (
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
          {entry.state === "sending" ? (
            <ProgressBar
              done={entry.percent}
              total={100}
              label={`Adding ${entry.name}`}
              valueText={`${entry.percent}% sent`}
              size="md"
              caption="percent"
            />
          ) : (
            <>
              <Button
                variant="ghost"
                size="xs"
                aria-label={`Dismiss ${entry.name}`}
                onClick={() => {
                  onDismiss(entry.id);
                }}
              >
                Dismiss
              </Button>
              <p className="w-full text-[13px] text-danger">{entry.problem}</p>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

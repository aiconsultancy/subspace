import { cn } from "cn";
import { useRef } from "react";

import { Button } from "@/components/ui/button.tsx";
import {
  attachmentKinds,
  maxAttachmentBytes,
} from "@/lib/files/attachment-rules.ts";
import { formatFileSize } from "@/lib/files/file-kind.ts";

const defaultHint = `Or drop files here, or paste a screenshot. Up to ${formatFileSize(maxAttachmentBytes)} each: ${attachmentKinds}.`;

export interface AttachmentDropZoneProps {
  /** A file is being dragged over the area that takes it. */
  readonly dragging: boolean;
  readonly onFiles: (files: readonly File[]) => void;
  /** No files can be added for now. */
  readonly disabled?: boolean | undefined;
  readonly label?: string;
  readonly hint?: string;
}

/**
 * Where files are added: "Add files" opens the file picker (several at
 * once); the panel or form around it also takes dropped and pasted files.
 */
export function AttachmentDropZone({
  dragging,
  onFiles,
  disabled = false,
  label = "Add files",
  hint = defaultHint,
}: AttachmentDropZoneProps) {
  const picker = useRef<HTMLInputElement>(null);

  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-dashed px-4 py-3",
        dragging ? "border-primary bg-primary/8" : "border-line",
      )}
    >
      <Button
        type="button"
        disabled={disabled}
        variant="outline"
        size="sm"
        onClick={() => {
          picker.current?.click();
        }}
      >
        {label}
      </Button>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        disabled={disabled}
        aria-label={label}
        onChange={(event) => {
          onFiles([...(event.target.files ?? [])]);
          // Choosing the same file again later is a new choice.
          event.target.value = "";
        }}
      />
      <p className="min-w-0 flex-1 text-[13px] text-muted-foreground">
        {dragging ? "Drop to add the files." : hint}
      </p>
    </div>
  );
}

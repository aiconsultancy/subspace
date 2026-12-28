import { cn } from "cn";
import { useRef } from "react";

import { Button } from "@/components/ui/button.tsx";
import { attachmentPolicy } from "@/lib/files/attachment-rules.ts";
import { formatFileSize } from "@/lib/files/file-kind.ts";

import type { RefObject } from "react";

const defaultHint = `Or drop files here, or paste a screenshot. Up to ${formatFileSize(attachmentPolicy.maxBytes)} each: ${attachmentPolicy.kindsLabel}.`;

export interface AttachmentDropZoneProps {
  /** A file is being dragged over the area that takes it. */
  readonly dragging: boolean;
  readonly onFiles: (files: readonly File[]) => void;
  /** No files can be added for now. */
  readonly disabled?: boolean | undefined;
  readonly label?: string;
  readonly hint?: string;
  readonly buttonId?: string | undefined;
  /** For a button elsewhere that opens the same file picker. */
  readonly picker?: RefObject<HTMLInputElement | null> | undefined;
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
  buttonId,
  picker,
}: AttachmentDropZoneProps) {
  const ownPicker = useRef<HTMLInputElement>(null);
  const input = picker ?? ownPicker;

  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-dashed px-4 py-3",
        dragging ? "border-primary bg-primary/8" : "border-line",
      )}
    >
      <Button
        id={buttonId}
        type="button"
        disabled={disabled}
        variant="outline"
        size="sm"
        // Room under it for the tile of an added file, which moves it down.
        className="scroll-mt-32 scroll-mb-[min(18rem,50vh)]"
        onClick={() => {
          input.current?.click();
        }}
      >
        {label}
      </Button>
      <input
        ref={input}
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

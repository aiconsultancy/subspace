import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import { fileBadge, formatFileSize } from "@/lib/files/file-kind.ts";
import { formatDate } from "@/lib/format/dates.ts";
import type { TeamsFile } from "@/integrations/teams-files/types.ts";

export function FileRow({ file }: { readonly file: TeamsFile }) {
  const [result, setResult] = useState<"copied" | "manual" | null>(null);

  async function copy() {
    try {
      await globalThis.navigator.clipboard.writeText(file.reference);
      setResult("copied");
    } catch {
      setResult("manual");
    }
  }

  return (
    <li className="flex flex-wrap items-center gap-3 py-4">
      <span
        aria-hidden="true"
        className="hidden w-14 rounded-md border border-line bg-card py-3 text-center font-mono text-xs font-semibold text-strong sm:block"
      >
        {fileBadge(file.fileName, file.contentType)}
      </span>
      <div className="min-w-0 flex-1 basis-52">
        <p className="font-medium break-all text-strong">{file.fileName}</p>
        <p className="mt-1 text-sm text-muted-foreground">
          {formatFileSize(file.sizeBytes)} ·{" "}
          <time dateTime={file.createdAt}>{formatDate(file.createdAt)}</time>
        </p>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <code className="select-all break-all text-muted-foreground">
          {file.reference}
        </code>
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-label={`Copy reference for ${file.fileName}`}
          onClick={() => {
            void copy();
          }}
        >
          {result === "copied" ? (
            <Check aria-hidden="true" />
          ) : (
            <Copy aria-hidden="true" />
          )}
          {result === "copied" ? "Copied" : "Copy"}
        </Button>
      </div>
      <output className="w-full text-sm empty:hidden">
        {result === "manual"
          ? "Select and copy the ATT reference above."
          : null}
        {result === "copied" ? (
          <span className="sr-only">Reference copied for {file.fileName}.</span>
        ) : null}
      </output>
    </li>
  );
}

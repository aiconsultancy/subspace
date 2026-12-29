import type { DocumentTemplateSummary } from "@/integrations/documents/types.ts";
import type { ReactNode } from "react";

interface TemplateRowProps {
  readonly template: DocumentTemplateSummary;
  /** The line under the title: its type, and when it was edited. */
  readonly caption: ReactNode;
  /** What stands at the end of the row, and below it where that is narrow. */
  readonly children: ReactNode;
}

export function TemplateRow({ template, caption, children }: TemplateRowProps) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2.5">
      <div className="min-w-0 flex-1 basis-48 wrap-anywhere">
        <p className="text-sm text-strong">
          {template.title}
          {template.archivedAt === null ? null : (
            <span className="ml-2 rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground">
              Archived
            </span>
          )}
        </p>
        <p className="text-xs text-muted-foreground">{caption}</p>
      </div>
      {children}
    </li>
  );
}

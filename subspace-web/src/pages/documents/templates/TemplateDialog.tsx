import { Suspense, lazy } from "react";

import { ArchiveTemplate } from "./ArchiveTemplate.tsx";

import type {
  DocumentTemplate,
  DocumentTemplateSummary,
} from "@/integrations/documents/types.ts";

// The editor for the text is large, so the page loads without it.
const WriteTemplate = lazy(async () => {
  const module = await import("./WriteTemplate.tsx");

  return { default: module.WriteTemplate };
});

/** Whose templates they are, and its name. */
export interface TemplateHome {
  readonly home: DocumentTemplate["home"];
  readonly name: string;
}

/** What the person is doing with a home's templates. */
export type TemplateTask =
  | { readonly kind: "new" }
  | {
      readonly kind: "archive" | "edit";
      readonly template: DocumentTemplateSummary;
    };

interface TemplateDialogProps {
  readonly owner: TemplateHome;
  readonly task: TemplateTask;
  readonly onClose: () => void;
}

export function TemplateDialog({ owner, task, onClose }: TemplateDialogProps) {
  if (task.kind === "archive")
    return <ArchiveTemplate template={task.template} onClose={onClose} />;

  return (
    <Suspense fallback={null}>
      <WriteTemplate
        owner={owner}
        template={task.kind === "edit" ? task.template : undefined}
        onClose={onClose}
      />
    </Suspense>
  );
}

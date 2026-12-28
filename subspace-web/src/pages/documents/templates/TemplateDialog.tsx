import { Suspense, lazy } from "react";

import { ArchiveTemplate } from "./ArchiveTemplate.tsx";

import type {
  DocumentTemplate,
  DocumentTemplateSummary,
} from "@/integrations/documents/types.ts";

// The editor for the text is large, so the page loads without it.
const forms = async () => import("./template-forms.ts");

const EditTemplate = lazy(async () => {
  const module = await forms();

  return { default: module.EditTemplate };
});

const NewTemplate = lazy(async () => {
  const module = await forms();

  return { default: module.NewTemplate };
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
  switch (task.kind) {
    case "new": {
      return (
        <Suspense fallback={null}>
          <NewTemplate
            home={owner.home}
            caption={owner.name}
            onClose={onClose}
          />
        </Suspense>
      );
    }

    case "edit": {
      return (
        <Suspense fallback={null}>
          <EditTemplate
            id={task.template.id}
            caption={owner.name}
            onClose={onClose}
          />
        </Suspense>
      );
    }

    case "archive": {
      return <ArchiveTemplate template={task.template} onClose={onClose} />;
    }
  }
}

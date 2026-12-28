import { ArchiveTemplate } from "./ArchiveTemplate.tsx";
import { EditTemplate } from "./EditTemplate.tsx";
import { NewTemplate } from "./NewTemplate.tsx";

import type {
  DocumentTemplate,
  DocumentTemplateSummary,
} from "@/integrations/documents/types.ts";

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
        <NewTemplate home={owner.home} caption={owner.name} onClose={onClose} />
      );
    }

    case "edit": {
      return (
        <EditTemplate
          id={task.template.id}
          caption={owner.name}
          onClose={onClose}
        />
      );
    }

    case "archive": {
      return <ArchiveTemplate template={task.template} onClose={onClose} />;
    }
  }
}

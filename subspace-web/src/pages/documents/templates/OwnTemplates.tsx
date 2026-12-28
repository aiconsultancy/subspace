import { DateText } from "@/components/patterns/DateText.tsx";

import { TemplateActions } from "./TemplateActions.tsx";
import { TemplateRow } from "./TemplateRow.tsx";
import { useTypeLabel } from "./use-type-label.ts";

import type { DocumentTemplateSummary } from "@/integrations/documents/types.ts";
import type { TemplateTask } from "./TemplateDialog.tsx";

interface OwnTemplatesProps {
  readonly templates: readonly DocumentTemplateSummary[];
  readonly canManage: boolean;
  readonly onTask: (task: TemplateTask) => void;
}

/** The templates that a home keeps, with what can be done to each. */
export function OwnTemplates({
  templates,
  canManage,
  onTask,
}: OwnTemplatesProps) {
  const labelOf = useTypeLabel();

  return (
    <ul
      aria-label="Document templates"
      className="divide-y divide-line border-t border-line"
    >
      {templates.map((template) => {
        const type = labelOf(template.documentTypeId);

        return (
          <TemplateRow
            key={template.id}
            template={template}
            caption={
              <>
                {type === undefined ? "Edited " : `${type} · Edited `}
                <DateText value={template.updatedAt} />
              </>
            }
          >
            {canManage ? (
              <TemplateActions
                template={template}
                onEdit={() => {
                  onTask({ kind: "edit", template });
                }}
                onArchive={() => {
                  onTask({ kind: "archive", template });
                }}
              />
            ) : null}
          </TemplateRow>
        );
      })}
    </ul>
  );
}

import { EditTemplate } from "./EditTemplate.tsx";
import { NewTemplate } from "./NewTemplate.tsx";

import type { DocumentTemplateSummary } from "@/integrations/documents/types.ts";
import type { TemplateHome } from "./TemplateDialog.tsx";

interface WriteTemplateProps {
  readonly owner: TemplateHome;
  /** The one to edit; undefined for a new one. */
  readonly template: DocumentTemplateSummary | undefined;
  readonly onClose: () => void;
}

/** The form for a template, with the editor for its text. */
export function WriteTemplate({
  owner: { home, name },
  template,
  onClose,
}: WriteTemplateProps) {
  return template ? (
    <EditTemplate id={template.id} caption={name} onClose={onClose} />
  ) : (
    <NewTemplate home={home} caption={name} onClose={onClose} />
  );
}

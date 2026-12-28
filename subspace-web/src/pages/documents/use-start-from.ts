import { useState } from "react";

import { useTemplates } from "@/integrations/documents/templates.ts";
import { useDocumentTypes } from "@/integrations/projects/document-types.ts";

import type { TemplatesQuery } from "@/integrations/documents/templates.ts";
import type { Project } from "@/integrations/projects/types.ts";

export type StartFromState = ReturnType<typeof useStartFrom>;

/** The templates to choose from: the home's first, then the organisation's. */
function offered({ data }: TemplatesQuery) {
  const { project = [], organisation = [] } = data ?? {};

  return [...project, ...organisation].filter(
    ({ archivedAt }) => archivedAt === null,
  );
}

/**
 * What a new document in this home starts from: a template that the home
 * offers, or no text and a type to choose.
 */
export function useStartFrom(home: Project) {
  const templates = useTemplates(home.id);
  const types = useDocumentTypes();
  const [templateId, setTemplateId] = useState<string | null>(null);
  const [typeId, setTypeId] = useState("");
  const offers = offered(templates);

  // As the list has it now, since somebody can change or archive it meanwhile.
  const template =
    templateId === null ? null : offers.find(({ id }) => id === templateId);

  const copiedType =
    template?.documentTypeId === null
      ? null
      : types.data?.items.find(({ id }) => id === template?.documentTypeId);

  return {
    home,
    templates,
    offers,
    templateId,
    /** Null for a blank document, undefined when the list has the chosen one no more. */
    template,
    /** The template's type: null for none, undefined while it is unknown. */
    copiedType,
    typeId,
    chosen: templateId !== null || typeId !== "",
    /** What `POST /documents` takes for the choice, or null until there is one. */
    body:
      template === undefined
        ? null
        : {
            ...(template && { templateId: template.id }),
            ...(!template && typeId !== "" && { documentTypeId: typeId }),
            // The API copies a template's type, but refuses to when it is retired.
            ...(copiedType?.isActive === false && { documentTypeId: null }),
          },
    handleTemplate: setTemplateId,
    handleType: setTypeId,
    /** A template or a type that is refused has changed since it was read. */
    refresh: () => {
      void templates.refetch();
      void types.refetch();
    },
  };
}

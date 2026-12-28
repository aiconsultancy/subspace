import { useState } from "react";

import { useTemplates } from "@/integrations/documents/templates.ts";
import { useDocumentTypes } from "@/integrations/projects/document-types.ts";

import type { DocumentTemplateSummary } from "@/integrations/documents/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

export type StartFromState = ReturnType<typeof useStartFrom>;

/**
 * What a new document in this home starts from: a template that the home
 * offers, or no text and a type to choose.
 */
export function useStartFrom(home: Project) {
  const templates = useTemplates(home.id);
  const types = useDocumentTypes();

  const [template, setTemplate] = useState<DocumentTemplateSummary | null>(
    null,
  );

  const [typeId, setTypeId] = useState("");

  const copiedType =
    template?.documentTypeId === null
      ? null
      : types.data?.items.find(({ id }) => id === template?.documentTypeId);

  return {
    home,
    templates,
    template,
    /** The template's type: null for none, undefined while it is unknown. */
    copiedType,
    typeId,
    chosen: template !== null || typeId !== "",
    /** What `POST /documents` takes for the choice. */
    body: {
      ...(template !== null && { templateId: template.id }),
      ...(template === null && typeId !== "" && { documentTypeId: typeId }),
      // The API copies a template's type, but refuses to when it is retired.
      ...(copiedType?.isActive === false && { documentTypeId: null }),
    },
    handleTemplate: setTemplate,
    handleType: setTypeId,
    /** A template or a type that is refused has changed since it was read. */
    refresh: () => {
      void templates.refetch();
      void types.refetch();
    },
  };
}

import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { useCreateDocument } from "@/integrations/documents/tree.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { splitFieldErrors, writeProblem } from "@/lib/api/messages.ts";
import { createdState } from "@/lib/document-history.ts";

import type { DocumentListItem } from "@/integrations/documents/types.ts";
import type { Project } from "@/integrations/projects/types.ts";
import type { DocumentSearch } from "@/lib/document-search.ts";

/** What to create: a page at the top of a home to choose, or one below a page, which has its home. */
export type NewDocumentTarget =
  | {
      readonly kind: "top";
      /** The home already chosen. */
      readonly project: Project;
      readonly homes: readonly Project[];
    }
  | {
      readonly kind: "child";
      /** The home of the page above. */
      readonly project: Project;
      readonly parent: Pick<DocumentListItem, "id" | "title">;
      /** The catalogue view that the new page leads back to. */
      readonly search: DocumentSearch;
    };

export type NewDocumentForm = ReturnType<typeof useNewDocument>;

/** Where a refused creation shows: beside its field, or above the form. */
function placeProblem(cause: Error | null) {
  if (cause === null) return { fields: {}, summary: null };

  const error = toApiError(cause);

  const { fields, others } = splitFieldErrors(error, {
    title: "title",
    documentTypeId: "type",
  });

  if (others.length > 0) return { fields, summary: others.join(" ") };

  return {
    fields,
    summary:
      Object.keys(fields).length > 0 ? null : writeProblem(error, "document"),
  };
}

/** A new document's fields. Once it is created, `onCreated` runs and its page opens, ready to write. */
export function useNewDocument(
  target: NewDocumentTarget,
  onCreated: () => void,
) {
  const { catalogueTrail, sessionResets } = useServices();
  const navigate = useNavigate();
  const create = useCreateDocument();
  const [home, setHome] = useState(target.project);
  const [title, setTitle] = useState("");
  const [typeId, setTypeId] = useState("");
  const [unnamed, setUnnamed] = useState(false);
  const { fields, summary } = placeProblem(create.error);
  const name = title.trim();

  return {
    home,
    title,
    typeId,
    titleError: unnamed ? "Enter a title." : fields.title,
    typeError: fields.type,
    /** What went wrong, when no field shows it. */
    summary,
    dirty: title !== "" || typeId !== "",
    saving: create.isPending,
    setHome,
    setTypeId,
    setTitle: (next: string) => {
      setTitle(next);
      setUnnamed(false);
    },
    /** Creates the document, unless it still needs a title. */
    submit: () => {
      setUnnamed(name === "");

      if (name === "" || create.isPending) return;

      const scope = sessionResets.scope();

      create.mutate(
        {
          title: name,
          ...(typeId !== "" && { documentTypeId: typeId }),
          ...(target.kind === "child"
            ? { parentId: target.parent.id }
            : { home: { kind: "project", projectId: home.id } }),
        },
        {
          onSuccess: ({ document }) => {
            if (!scope.current) return;

            for (const { id } of document.path)
              catalogueTrail.setOpen(id, true);

            onCreated();
            void navigate({
              to: "/projects/$projectKey/documents/$documentId",
              params: { projectKey: home.key, documentId: document.id },
              search:
                target.kind === "child"
                  ? target.search
                  : { catalogueProject: home.key },
              state: createdState,
            });
          },
        },
      );
    },
  };
}

import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { useCreateDocument } from "@/integrations/documents/tree.ts";
import { createdState } from "@/lib/document-history.ts";

import { placeProblem } from "./place-problem.ts";
import { useStartFrom } from "./use-start-from.ts";

import type { DocumentListItem } from "@/integrations/documents/types.ts";
import type { Project } from "@/integrations/projects/types.ts";
import type { DocumentSearch } from "@/lib/document-search.ts";

/** What to create: a page at the top of a home to choose, or one below a page, which has its home. */
export type NewDocumentTarget =
  | {
      readonly kind: "top";
      readonly inProject: boolean;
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

/** The form's name for each field that the API can refuse. */
const fieldNames = {
  title: "title",
  templateId: "template",
  documentTypeId: "type",
} as const;

const choiceGone =
  "The template you chose is no longer offered. Choose what to start from.";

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
  const [unnamed, setUnnamed] = useState(false);
  const start = useStartFrom(home);

  const { fields, summary } = placeProblem(
    create.error,
    "document",
    fieldNames,
  );

  // The person may have chosen something else to start from since.
  const refused =
    create.variables?.templateId === start.template?.id ? fields : {};

  const name = title.trim();

  return {
    home,
    title,
    start,
    titleError: unnamed ? "Enter a title." : fields.title,
    templateError: start.body === null ? choiceGone : refused.template,
    typeError: refused.type,
    /** What went wrong, when no field shows it. */
    summary,
    dirty: title !== "" || start.chosen,
    saving: create.isPending,
    /** Another home offers other templates, so that choice starts again. */
    setHome: (next: Project) => {
      setHome(next);
      start.handleTemplate(null);
    },
    setTitle: (next: string) => {
      setTitle(next);
      setUnnamed(false);
    },
    /** Creates the document, unless it still needs a title or something to start from. */
    submit: () => {
      setUnnamed(name === "");

      if (name === "" || start.body === null || create.isPending) return;

      const scope = sessionResets.scope();

      create.mutate(
        {
          title: name,
          ...start.body,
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
                  : {
                      catalogueProject: home.key,
                      catalogueInProject: target.inProject || undefined,
                    },
              state: createdState,
            });
          },
          onError: start.refresh,
        },
      );
    },
  };
}

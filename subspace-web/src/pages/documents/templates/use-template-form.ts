import { useState } from "react";

import { documentContentLimit } from "@/integrations/documents/types.ts";

import { placeProblem } from "@/pages/documents/place-problem.ts";

import type { DocumentTemplate } from "@/integrations/documents/types.ts";

export type TemplateText = Pick<
  DocumentTemplate,
  "title" | "content" | "documentTypeId"
>;

export type TemplateForm = ReturnType<typeof useTemplateForm>;

export const emptyTemplate: TemplateText = {
  title: "",
  content: "",
  documentTypeId: null,
};

/** The form's name for each field that the API can refuse. */
const fieldNames = {
  title: "title",
  documentTypeId: "type",
  content: "content",
} as const;

/**
 * A template's fields. They start as `saved`, and one that the person leaves
 * alone follows it. `error` is what the API said about the last write.
 */
export function useTemplateForm(saved: TemplateText, error: Error | null) {
  const [edits, setEdits] = useState<Partial<TemplateText>>({});
  const [unnamed, setUnnamed] = useState(false);
  const { fields, summary } = placeProblem(error, "template", fieldNames);
  const { title, content, documentTypeId } = { ...saved, ...edits };
  const name = title.trim();

  const edit = (change: Partial<TemplateText>) => {
    setEdits({ ...edits, ...change });
  };

  return {
    title,
    content,
    typeId: documentTypeId ?? "",
    /** It stays on offer when it is retired. */
    savedTypeId: saved.documentTypeId,
    titleError: unnamed ? "Enter a title." : fields.title,
    typeError: fields.type,
    contentError: fields.content,
    /** What went wrong, when no field shows it. */
    summary,
    dirty:
      name !== saved.title ||
      content !== saved.content ||
      documentTypeId !== saved.documentTypeId,
    setTitle: (next: string) => {
      edit({ title: next });
      setUnnamed(false);
    },
    handleContent: (next: string) => {
      edit({ content: next });
    },
    handleType: (next: string) => {
      edit({ documentTypeId: next === "" ? null : next });
    },
    /** What to save, or null while something is missing or too long. */
    complete: () => {
      setUnnamed(name === "");

      return name === "" || content.length > documentContentLimit
        ? null
        : { title: name, content, documentTypeId };
    },
  };
}

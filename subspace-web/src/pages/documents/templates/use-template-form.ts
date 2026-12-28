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

/** `text` over a newer version: a field that says what `base` said takes the newer one. */
function rebased(
  text: TemplateText,
  base: TemplateText,
  newer: TemplateText,
): TemplateText {
  return {
    title: text.title.trim() === base.title ? newer.title : text.title,
    content: text.content === base.content ? newer.content : text.content,
    documentTypeId:
      text.documentTypeId === base.documentTypeId
        ? newer.documentTypeId
        : text.documentTypeId,
  };
}

/**
 * A template's fields. They start as `saved`, and when that is another version
 * they keep only what the person changed. `error` is what the API said about
 * the last write.
 */
export function useTemplateForm(saved: TemplateText, error: Error | null) {
  const [base, setBase] = useState(saved);
  const [text, setText] = useState(saved);
  const [unnamed, setUnnamed] = useState(false);

  if (base !== saved) {
    setBase(saved);
    setText(rebased(text, base, saved));
  }

  const { fields, summary } = placeProblem(error, "template", fieldNames);
  const { title, content, documentTypeId } = text;
  const name = title.trim();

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
      setText({ ...text, title: next });
      setUnnamed(false);
    },
    handleContent: (next: string) => {
      setText({ ...text, content: next });
    },
    handleType: (next: string) => {
      setText({ ...text, documentTypeId: next === "" ? null : next });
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

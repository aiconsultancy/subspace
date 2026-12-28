/** What a write of a document template may hold, as the API checks it. */
import { documentContentLimit } from "@/integrations/documents/types.ts";
import { isRecord } from "@/lib/is-record.ts";

import { fieldProblem } from "./document-pages-rules.ts";
import { activeDocumentType } from "./document-types.ts";
import { savedTitle } from "./documents-store.ts";

import type { DocumentTemplate } from "@/integrations/documents/types.ts";

/** Where a new template belongs, or null when that is not a home for one. */
export function homeOf(input: unknown): DocumentTemplate["home"] | null {
  if (!isRecord(input)) return null;

  const { kind, projectId } = input;

  if (kind === "organisation") return { kind };

  return kind === "project" && typeof projectId === "string"
    ? { kind, projectId }
    : null;
}

/** The title and text of a template, or the refusal of the field that does not fit. */
export function textOf({ title, content }: Record<string, unknown>) {
  const name = savedTitle(title);

  if (name === null)
    return fieldProblem("title", "Use 1 to 200 characters on one line.");

  return typeof content === "string" &&
    content.length <= documentContentLimit &&
    !content.includes("\0")
    ? { title: name, content }
    : fieldProblem(
        "content",
        "Use at most 200,000 characters, without a NUL character.",
      );
}

/** The type asked for. A missing one keeps the current type, retired or not. */
export function typeOf(requested: unknown, current: string | null) {
  if (requested === undefined || requested === current) return current;

  if (requested === null) return null;

  return typeof requested === "string" && activeDocumentType(requested)
    ? requested
    : fieldProblem(
        "documentTypeId",
        "Choose an active document type in this organisation.",
      );
}

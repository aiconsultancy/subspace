import { DateText } from "@/components/patterns/DateText.tsx";

import { savedByName } from "./project-documents.ts";

import type { ProjectRevision } from "@/integrations/documents/types.ts";

/** The revision on screen, with who saved it and when. */
export function ProjectRevisionLine({
  shown,
  latest,
  savedAt,
  savedBy,
}: Pick<ProjectRevision, "savedAt" | "savedBy"> & {
  readonly shown: number;
  readonly latest: number;
}) {
  return (
    <p className="text-[13px] text-muted-foreground">
      Revision {shown}
      {shown === latest ? ", the latest" : ` of ${latest}`} ·{" "}
      {savedByName(savedBy)} · <DateText value={savedAt} />
    </p>
  );
}

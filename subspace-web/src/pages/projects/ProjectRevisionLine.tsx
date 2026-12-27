import { DateText } from "@/components/patterns/DateText.tsx";

import { savedByName } from "./project-documents.ts";

import type { ProjectRevision } from "@/integrations/documents/types.ts";

/** The revision on screen, with who saved it and when once that is known. */
export function ProjectRevisionLine({
  shown,
  latest,
  entry,
}: {
  readonly shown: number;
  readonly latest: number;
  readonly entry: Pick<ProjectRevision, "savedAt" | "savedBy"> | undefined;
}) {
  return (
    <p className="text-[13px] text-muted-foreground">
      Revision {shown}
      {shown === latest ? ", the latest" : ` of ${latest}`}
      {entry === undefined ? null : (
        <>
          {" "}
          · {savedByName(entry.savedBy)} · <DateText value={entry.savedAt} />
        </>
      )}
    </p>
  );
}

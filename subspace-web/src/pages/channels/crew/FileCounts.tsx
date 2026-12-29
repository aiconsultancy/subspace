import type { CrewDiffFile } from "@/integrations/fleets/types.ts";

export function FileCounts({
  additions,
  deletions,
}: Pick<CrewDiffFile, "additions" | "deletions">) {
  if (additions === null || deletions === null) return null;

  return (
    <span className="shrink-0 font-mono text-xs">
      <span className="sr-only">
        {additions} additions and {deletions} deletions
      </span>
      <span aria-hidden="true">
        <span className="text-success">+{additions}</span>{" "}
        <span className="text-destructive">−{deletions}</span>
      </span>
    </span>
  );
}

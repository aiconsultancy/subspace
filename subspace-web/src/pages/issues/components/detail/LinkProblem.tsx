import { isApiError, toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

interface LinkProblemProps {
  readonly error: Error | null;
  /** What to say when someone else changed the issue first. */
  readonly conflictText: string;
}

/** Why documents were not linked or unlinked. */
export function LinkProblem({ error, conflictText }: LinkProblemProps) {
  if (error === null) return null;

  const problem = toApiError(error);

  return (
    <p role="alert" className="text-[13px] text-danger">
      {isApiError(problem, "versionConflict")
        ? conflictText
        : writeProblem(problem, "document")}
    </p>
  );
}

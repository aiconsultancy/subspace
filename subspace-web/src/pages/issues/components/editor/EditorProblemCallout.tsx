import { Callout } from "@/components/patterns/Callout.tsx";
import { Button } from "@/components/ui/button.tsx";

import type { EditorProblem } from "./editor-mode.ts";

export interface EditorProblemCalloutProps {
  readonly problem: EditorProblem;
  readonly loading: boolean;
  readonly onLoad: () => void;
}

/** A failed save: the sentence, other fields' messages, and the conflict action. */
export function EditorProblemCallout({
  problem,
  loading,
  onLoad,
}: EditorProblemCalloutProps) {
  return (
    <Callout tone={problem.note === true ? "info" : "error"} className="mb-4">
      <p>{problem.message}</p>
      {problem.others === undefined || problem.others.length === 0 ? null : (
        <ul className="mt-1 list-disc pl-5">
          {problem.others.map((text) => (
            <li key={text}>{text}</li>
          ))}
        </ul>
      )}
      {problem.conflict === true ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="mt-2"
          disabled={loading}
          onClick={onLoad}
        >
          Load their changes
        </Button>
      ) : null}
    </Callout>
  );
}

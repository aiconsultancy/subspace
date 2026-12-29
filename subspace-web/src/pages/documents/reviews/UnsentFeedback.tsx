import { Callout } from "@/components/patterns/Callout.tsx";
import { Button } from "@/components/ui/button.tsx";

import { useReviewInputs } from "./review-inputs.ts";

interface UnsentProps {
  readonly quote?: string | undefined;
  readonly onDiscard?: () => void;
}

export function UnsentFeedback({ quote, onDiscard }: UnsentProps) {
  const { note, setNote } = useReviewInputs();

  if (!note || (!note.text && !quote)) return null;

  return (
    <Callout tone="warning">
      Unsent feedback on draft {note.number}. Copy anything you want to keep,
      then discard it to review another draft.
      {quote ? (
        <q className="wrap-anywhere whitespace-pre-wrap">{quote}</q>
      ) : null}
      <p className="wrap-anywhere whitespace-pre-wrap">{note.text}</p>
      <Button
        size="xs"
        variant="link"
        onClick={() => {
          if (onDiscard) onDiscard();
          else setNote(undefined);
        }}
      >
        Discard feedback
      </Button>
    </Callout>
  );
}

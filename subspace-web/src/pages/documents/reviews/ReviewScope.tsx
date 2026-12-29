import { useEffect, useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { Callout } from "@/components/patterns/Callout.tsx";
import { Button } from "@/components/ui/button.tsx";
import { DocumentPending } from "@/pages/documents/components/DocumentPending.tsx";
import { Textarea } from "@/components/ui/input.tsx";

import { ReviewInputs } from "./review-inputs.ts";
import { UnsentFeedback } from "./UnsentFeedback.tsx";

import type { ComponentProps, ReactNode } from "react";
import type { LocalEdits, ReviewNote } from "./review-inputs.ts";

interface ReviewScopeProps {
  readonly available: boolean;
  /** A project page shows its pending state here. A document by ID handles
   * its own while it looks up the project. */
  readonly pending?: Pick<
    ComponentProps<typeof DocumentPending>,
    "search" | "error"
  > & { readonly handleRetry: () => void };
  readonly children: ReactNode;
}

/** One document in one session. Never keep server snapshots or quotes here.
 * If the reader unmounts, edits can only be copied, even after a retry. */
export function ReviewScope({
  available,
  pending,
  children,
}: ReviewScopeProps) {
  const { sessionResets } = useServices();
  const [edits, setEdits] = useState<LocalEdits>();
  const [note, setNote] = useState<ReviewNote>();

  useEffect(
    () =>
      sessionResets.register(() => {
        setEdits(undefined);
        setNote(undefined);
      }),
    [sessionResets],
  );

  if (!available && edits && !edits.interrupted)
    setEdits({ ...edits, interrupted: true });

  return (
    <ReviewInputs value={{ edits, setEdits, note, setNote }}>
      {!available && pending ? (
        <DocumentPending
          kind="project"
          search={pending.search}
          error={pending.error}
          onRetry={pending.handleRetry}
        />
      ) : null}
      {edits?.interrupted ? (
        <Callout tone="warning">
          The shared editor closed when the document became unavailable. Copy
          your unsaved changes before you leave.
          <Textarea
            readOnly
            aria-label="Unsaved changes"
            rows={6}
            value={[edits.title, edits.content]
              .filter((field) => field !== undefined)
              .join("\n")}
          />
          <Button
            size="xs"
            variant="link"
            onClick={() => {
              setEdits(undefined);
            }}
          >
            Discard unsaved changes
          </Button>
        </Callout>
      ) : null}
      {available ? null : <UnsentFeedback />}
      {children}
    </ReviewInputs>
  );
}

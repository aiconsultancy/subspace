import { Button } from "@/components/ui/button.tsx";

import { ListNotice } from "./ListNotice.tsx";
import { readableText } from "./readable-text.ts";

export interface ListNoticesProps {
  /** Why the server put us out of the channel, when it did. */
  readonly refusal: string | null;
  /** The message that the address named was not found. */
  readonly isMissing: boolean;
  readonly onDismissMissing: () => void;
}

/** What the reader should know about the messages under it. */
export function ListNotices({
  refusal,
  isMissing,
  onDismissMissing,
}: ListNoticesProps) {
  return (
    <>
      {refusal === null ? null : (
        <ListNotice>
          You are no longer in this channel: {readableText(refusal)}
        </ListNotice>
      )}
      {isMissing ? (
        <ListNotice>
          The message was not found. It may be too old to load here.
          <Button
            variant="outline"
            size="xs"
            className="max-md:h-11"
            onClick={onDismissMissing}
          >
            Close
          </Button>
        </ListNotice>
      ) : null}
    </>
  );
}

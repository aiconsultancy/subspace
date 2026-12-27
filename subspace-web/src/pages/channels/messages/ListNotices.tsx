import { Button } from "@/components/ui/button.tsx";

import { ListNotice } from "./ListNotice.tsx";
import { readableText } from "./readable-text.ts";

export interface ListNoticesProps {
  /** Why the reader is not in the channel, when that is so. */
  readonly refusal: string | null;
  readonly onJoin: () => void;
  /** The message that the address named was not found. */
  readonly isMissing: boolean;
  readonly onDismissMissing: () => void;
}

/** What the reader should know about the messages under it. */
export function ListNotices({
  refusal,
  onJoin,
  isMissing,
  onDismissMissing,
}: ListNoticesProps) {
  return (
    <>
      {refusal === null ? null : (
        <ListNotice>
          You are not in this channel. {readableText(refusal)}
          <Button
            variant="outline"
            size="xs"
            className="max-md:h-11"
            onClick={onJoin}
          >
            Join again
          </Button>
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

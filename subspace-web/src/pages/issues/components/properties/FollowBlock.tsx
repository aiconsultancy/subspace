import { Button } from "@/components/ui/button.tsx";
import { useSetFollowing } from "@/integrations/issues/mutations.ts";
import { useFollowing } from "@/integrations/issues/queries.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeErrorSentence } from "@/pages/issues/messages.ts";

import type { IssueDetail } from "@/integrations/issues/types.ts";

export interface FollowBlockProps {
  readonly issue: IssueDetail;
  readonly userId: string;
  readonly onNotice: (notice: string | null) => void;
}

/** Follow or Stop following, for everyone, viewers included. */
export function FollowBlock({ issue, userId, onNotice }: FollowBlockProps) {
  const key = issue.identifier;
  const following = useFollowing(key, userId, true);
  const change = useSetFollowing(key);
  const what = issue.type === "tracker" ? "tracker" : "issue";
  const on = following.data === true;

  const toggle = async () => {
    onNotice(null);

    try {
      await change.mutateAsync(!on);
    } catch (error) {
      onNotice(writeErrorSentence(toApiError(error)));
    }
  };

  return (
    <div className="mt-5 flex flex-col items-start gap-2">
      <Button
        variant="secondary"
        size="sm"
        disabled={change.isPending || following.data === undefined}
        onClick={() => {
          void toggle();
        }}
      >
        {on ? "Stop following" : "Follow"}
      </Button>
      <p className="text-xs text-muted-foreground">
        {on ? `You follow this ${what}.` : "Follow to see it under My issues."}
      </p>
    </div>
  );
}

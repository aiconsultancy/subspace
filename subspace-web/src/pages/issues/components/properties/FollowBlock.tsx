import { FollowControl } from "@/components/patterns/FollowControl.tsx";
import { useSetFollowing } from "@/integrations/issues/mutations.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import type { IssueDetail } from "@/integrations/issues/types.ts";

export interface FollowBlockProps {
  readonly issue: IssueDetail;
  readonly onNotice: (notice: string | null) => void;
}

/** Follow or Stop following, for everyone, viewers included. */
export function FollowBlock({ issue, onNotice }: FollowBlockProps) {
  const change = useSetFollowing(issue.identifier);

  const follow = async (following: boolean) => {
    onNotice(null);

    try {
      await change.mutateAsync(following);
    } catch (error) {
      onNotice(writeProblem(toApiError(error), "issue"));
    }
  };

  return (
    <div className="mt-5">
      <FollowControl
        following={issue.subscription.subscribed}
        what={issue.type === "tracker" ? "tracker" : "issue"}
        reason="Follow to see it under My issues."
        busy={change.isPending}
        onChange={(following) => {
          void follow(following);
        }}
      />
    </div>
  );
}

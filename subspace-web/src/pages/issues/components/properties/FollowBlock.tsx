import { Button } from "@/components/ui/button.tsx";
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
  const what = issue.type === "tracker" ? "tracker" : "issue";
  const on = issue.subscription.subscribed;

  const toggle = async () => {
    onNotice(null);

    try {
      await change.mutateAsync(!on);
    } catch (error) {
      onNotice(writeProblem(toApiError(error), "issue"));
    }
  };

  return (
    <div className="mt-5 flex flex-col items-start gap-2">
      <Button
        variant="secondary"
        size="sm"
        disabled={change.isPending}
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

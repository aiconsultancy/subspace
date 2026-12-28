import { FollowControl } from "@/components/patterns/FollowControl.tsx";
import { useFollowDocument } from "@/integrations/documents/comment-writes.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import type { ProjectDocument } from "@/integrations/documents/types.ts";

/** Follows a document or stops, for everyone who can read it, also when it is archived. */
export function FollowDocument({
  document: { id, subscription },
}: {
  readonly document: Pick<ProjectDocument, "id" | "subscription">;
}) {
  const follow = useFollowDocument(id);

  return (
    <>
      <FollowControl
        following={subscription.subscribed}
        what="document"
        reason="Follow to hear of comments and new revisions in your Inbox."
        busy={follow.isPending}
        onChange={(following) => {
          follow.mutate(following);
        }}
      />
      {follow.isError ? (
        <p role="alert" className="text-sm text-danger">
          {writeProblem(toApiError(follow.error), "document")}
        </p>
      ) : null}
    </>
  );
}

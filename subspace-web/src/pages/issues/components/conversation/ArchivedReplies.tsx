import { useArchivedReplies } from "@/integrations/issues/queries.ts";

import { ArchivePage } from "./ArchivePage.tsx";
import { CommentArticle } from "./CommentArticle.tsx";
import { useCursorHistory } from "./use-cursor-history.ts";

import type { Conversation } from "./use-conversation.ts";

interface ArchivedRepliesProps {
  readonly issueKey: string;
  readonly conversation: Conversation;
  readonly userId: string;
  readonly rootId: string;
}

/** Replies to an archived root, requested after the person opens them. */
export function ArchivedReplies({
  issueKey,
  rootId,
  conversation,
  userId,
}: ArchivedRepliesProps) {
  const navigation = useCursorHistory();
  const replies = useArchivedReplies(issueKey, rootId, navigation.cursor);

  return (
    <div className="ml-3.5 border-l-2 border-line pl-3.5">
      <ArchivePage
        query={replies}
        navigation={navigation}
        label="archived replies"
      >
        {replies.data ? (
          <ol className="flex flex-col gap-2.5">
            {replies.data.items.map((reply) => (
              <li key={reply.id}>
                <CommentArticle
                  comment={reply}
                  thread={null}
                  conversation={conversation}
                  canDiscuss={false}
                  userId={userId}
                />
              </li>
            ))}
          </ol>
        ) : null}
      </ArchivePage>
    </div>
  );
}

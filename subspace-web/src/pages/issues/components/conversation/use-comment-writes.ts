import {
  useEditComment,
  usePostComment,
  useResolveThread,
} from "@/integrations/issues/mutations.ts";

import type { Comment, EvidenceIssue } from "@/integrations/issues/types.ts";

/** The conversation's writes, and whether one is running. */
export function useCommentWrites(issue: EvidenceIssue) {
  const post = usePostComment(issue);
  const edit = useEditComment(issue);
  const resolve = useResolveThread(issue);

  return {
    busy: post.isPending || edit.isPending || resolve.isPending,
    /** The thread that a comment is being posted to; null for a new one. */
    postingTo: post.isPending ? post.variables.parentCommentId : undefined,
    /** The comment whose edit is being saved. */
    saving: edit.isPending ? edit.variables.comment.id : undefined,
    post: async (body: string, parentCommentId: string | null) =>
      post.mutateAsync({ body, parentCommentId }),
    edit: async (comment: Pick<Comment, "id" | "version">, body: string) =>
      edit.mutateAsync({ comment, body }),
    resolve: async (root: Comment, resolved: boolean) =>
      resolve.mutateAsync({ comment: root, resolved }),
  };
}

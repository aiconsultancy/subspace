import {
  useEditComment,
  usePostComment,
  useResolveThread,
  useSetThreadArchive,
} from "@/integrations/issues/mutations.ts";

import type { Comment } from "@/integrations/issues/types.ts";

/** The conversation's writes, and whether one is running. */
export function useCommentWrites(key: string) {
  const post = usePostComment(key);
  const edit = useEditComment(key);
  const resolve = useResolveThread(key);
  const archive = useSetThreadArchive(key);

  return {
    busy:
      post.isPending ||
      edit.isPending ||
      resolve.isPending ||
      archive.isPending,
    post: async (body: string, parentCommentId: string | null) =>
      post.mutateAsync({ body, parentCommentId }),
    edit: async (comment: Pick<Comment, "id" | "version">, body: string) =>
      edit.mutateAsync({ comment, body }),
    archive: async (root: Comment, archived: boolean) =>
      archive.mutateAsync({ comment: root, archived }),
    resolve: async (root: Comment, resolved: boolean) =>
      resolve.mutateAsync({ comment: root, resolved }),
  };
}

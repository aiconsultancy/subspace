import { useRef, useState } from "react";

import { useIdentity } from "@/integrations/identity/queries.ts";
import { issueThreadArchiveFeature } from "@/integrations/identity/types.ts";
import { useSetThreadArchive } from "@/integrations/issues/mutations.ts";
import { useThreads } from "@/integrations/issues/queries.ts";
import { toApiError, unlessGone } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";
import { useTargetComment } from "@/lib/hooks/use-comment-anchor.ts";

import type { Thread } from "@/integrations/issues/api.ts";
import type { Comment, EvidenceIssue } from "@/integrations/issues/types.ts";

type View = "active" | "archived";

export function findComment(
  threads: readonly Thread[] | undefined,
  id: string,
): Comment | undefined {
  for (const thread of threads ?? []) {
    if (thread.root.id === id) return thread.root;

    const reply = thread.replies.find((comment) => comment.id === id);

    if (reply) return reply;
  }

  return undefined;
}

/** Read the archive on demand, including for a link to an archived reply. */
export function useThreadArchive(
  issue: EvidenceIssue,
  active: readonly Thread[] | undefined,
) {
  const { me } = useIdentity();
  const supported = me.features.includes(issueThreadArchiveFeature);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const target = useTargetComment();
  const [selection, setSelection] = useState<View>();

  const lookup =
    selection === undefined &&
    target !== undefined &&
    active !== undefined &&
    !findComment(active, target);

  const query = useThreads(
    issue.identifier,
    supported && (selection === "archived" || lookup),
    true,
  );

  const threads = unlessGone(query.data, query.error);

  const archived =
    supported &&
    (selection === "archived" ||
      (lookup && findComment(threads, target) !== undefined));

  const mutation = useSetThreadArchive(issue);
  const error = mutation.error && toApiError(mutation.error);

  return {
    supported,
    archived,
    headingRef,
    threads,
    query,
    canChange: supported && me.kind === "human",
    busy: mutation.isPending,
    notice:
      error?.kind === "versionConflict"
        ? "Someone else changed this thread. Check the latest comments before trying again."
        : error && writeProblem(error, "thread"),
    handleSelect: (view: View) => {
      setSelection(view);

      if (!mutation.isPending) mutation.reset();
    },
    move: (root: Comment) => {
      // The focused action disappears on success. Keep keyboard navigation
      // at Comments, without stealing focus if the person moved elsewhere.
      setSelection(archived ? "archived" : "active");
      mutation.mutate(
        { root, archived: !archived },
        {
          onSettled: () => {
            if (document.activeElement === document.body)
              headingRef.current?.focus();
          },
        },
      );
    },
  };
}

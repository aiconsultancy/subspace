import { useRef } from "react";

import { useIdentity } from "@/integrations/identity/queries.ts";
import { issueThreadArchiveFeature } from "@/integrations/identity/types.ts";
import { useSetThreadArchive } from "@/integrations/issues/mutations.ts";
import {
  useCommentLocation,
  useThreads,
} from "@/integrations/issues/queries.ts";
import { toApiError, unlessGone } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";
import {
  useCommentChoice,
  useTargetComment,
} from "@/lib/hooks/use-comment-anchor.ts";

import type { Paging } from "./use-archive-replies.ts";
import { useArchiveReplies } from "./use-archive-replies.ts";

import type {
  Comment,
  EvidenceIssue,
  Thread,
} from "@/integrations/issues/types.ts";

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

  const [selection, setSelection] = useCommentChoice<View>(target);

  const lookup =
    selection === undefined &&
    target !== undefined &&
    active !== undefined &&
    !findComment(active, target);

  const enabled = supported && (selection === "archived" || lookup);
  const query = useThreads(issue.identifier, enabled, true);

  const threadPaging: Paging = {
    more: query.hasNextPage,
    busy: query.isFetchingNextPage,
    failed: query.isFetchNextPageError,
    extended: query.data?.extended ?? false,
    load: () => {
      void query.fetchNextPage();
    },
  };

  const { expanded: loaded, paging } = useArchiveReplies(
    issue.identifier,
    unlessGone(query.data?.items, query.error),
    enabled,
  );

  const missing =
    lookup &&
    (!supported || loaded !== undefined) &&
    !findComment(loaded, target);

  const location = useCommentLocation(issue, missing ? target : undefined);

  const linked = missing
    ? unlessGone(location.data, location.error)
    : undefined;

  const threads = linked?.root.archivedAt
    ? includeLinked(loaded, linked)
    : loaded;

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
    active:
      linked && !linked.root.archivedAt
        ? includeLinked(active, linked)
        : active,
    threads,
    paging,
    threadPaging,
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

function includeLinked(threads: readonly Thread[] | undefined, linked: Thread) {
  const prior = threads?.find((thread) => thread.root.id === linked.root.id);

  if (!prior) return [...(threads ?? []), linked];
  const ids = new Set(prior.replies.map((reply) => reply.id));

  const replies = [
    ...prior.replies,
    ...linked.replies.filter((reply) => !ids.has(reply.id)),
  ];

  return threads?.map((thread) =>
    thread === prior ? { ...prior, root: linked.root, replies } : thread,
  );
}

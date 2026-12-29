import { useInfiniteQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useServices } from "@/app/services-context.ts";
import {
  checkoutChanged,
  crewDiffQuery,
  crewPatchQuery,
  crewUnavailable,
} from "@/integrations/fleets/crew-queries.ts";
import { isApiError, toApiError } from "@/lib/api/errors.ts";

import type { CrewTarget } from "@/integrations/fleets/crew-queries.ts";
import type { CrewDiff, CrewDiffFile } from "@/integrations/fleets/types.ts";

// The gateway addresses patches by repository-relative path. Display rows
// can carry longer or escaped names, whose inline preview is still useful.
function addressable(path: string) {
  return (
    Array.from(path).length <= 4096 &&
    !/[\p{Cc}\\]/u.test(path) &&
    path
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function firstPatchPage(
  summary: CrewDiff | undefined,
  files: readonly CrewDiffFile[],
  file: CrewDiffFile | undefined,
) {
  if (summary === undefined || file === undefined || file.binary === true)
    return null;

  const page = file.patchNextPage;

  if (
    !page ||
    !addressable(file.path) ||
    files.filter(({ path }) => path === file.path).length !== 1
  )
    return null;

  return { page, path: file.path, at: summary.fingerprint };
}

function comparison({ mode, head, branch, base }: CrewDiff) {
  const baseRef =
    base === null ? "empty tree" : `${base.ref} (${base.commit.slice(0, 7)})`;

  const headRef = head === null ? "empty tree" : `HEAD (${head.slice(0, 7)})`;
  const checkout = branch ?? "detached checkout";

  if (mode === "working") return `Working tree compared with ${headRef}.`;

  if (mode === "committed")
    return `${checkout} at ${headRef} compared with ${baseRef}.`;

  return `${checkout}, including uncommitted changes, compared with ${baseRef}.`;
}

const blocksSnapshot = (error: unknown) =>
  checkoutChanged(error) || crewUnavailable(error);

/** Keeps paging inside one fingerprint and only continues unambiguous paths. */
export function useDiffSnapshot(target: CrewTarget) {
  const { api } = useServices();

  const [selection, setSelection] = useState<{
    readonly index: number;
    readonly fingerprint: string;
  } | null>(null);

  const diff = useInfiniteQuery(crewDiffQuery(api, target));
  const pages = diff.data?.pages;
  const summary = pages?.[0];
  const files = pages?.flatMap((page) => page.files) ?? [];

  const index =
    selection !== null && summary?.fingerprint === selection.fingerprint
      ? selection.index
      : 0;

  const file = files[index];

  const completeList =
    !pages?.at(-1)?.nextPage && summary?.total === files.length;

  const candidate = firstPatchPage(summary, files, file);
  const firstPatch = completeList ? candidate : null;
  const patch = useInfiniteQuery(crewPatchQuery(api, target, firstPatch));

  const blockingError = [diff.error, patch.error].find((failure) =>
    blocksSnapshot(failure),
  );

  const patchPages = patch.data?.pages;

  const source = [
    file?.patch,
    ...(patchPages?.map((page) => page.file.patch) ?? []),
  ].join("");

  const invalidPath = isApiError(patch.error, "invalid");
  const busy = diff.isFetching || patch.isFetching;

  return {
    read: {
      summary,
      comparison: summary === undefined ? undefined : comparison(summary),
      files,
      index,
      completeList,
      pending: diff.isPending,
      busy,
      more: diff.hasNextPage,
      failed: diff.isFetchNextPageError,
      refreshFailed: diff.isRefetchError && !diff.isFetchNextPageError,
    },
    current: {
      file,
      source,
      needsFiles: candidate !== null && !completeList && diff.hasNextPage,
      incomplete: Boolean((patchPages?.at(-1)?.file ?? file)?.patchNextPage),
      more:
        firstPatch !== null &&
        (patch.data === undefined || patch.hasNextPage) &&
        !invalidPath,
      failed: patch.error !== null && !invalidPath,
    },
    error: diff.error === null ? null : toApiError(diff.error),
    blocked: blockingError ? toApiError(blockingError) : null,
    refresh: () => {
      void diff.refetch();
    },
    select: (next: number) => {
      if (summary !== undefined)
        setSelection({ index: next, fingerprint: summary.fingerprint });
    },
    nextFiles: () => {
      void diff.fetchNextPage();
    },
    nextPatch: () => {
      void patch.fetchNextPage();
    },
  };
}

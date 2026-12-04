import { useRosters } from "@/integrations/admin/queries.ts";
import { accessRows, initiativeChain } from "@/integrations/admin/roster.ts";
import { toApiError } from "@/lib/api/errors.ts";

import type { AdminInitiative } from "@/integrations/admin/api.ts";
import type { AncestorRoster } from "@/integrations/admin/roster.ts";

/**
 * The selected initiative's roster and every roster above it, and the
 * access table's rows once all of them are read.
 */
export function useAccessRosters(
  selected: AdminInitiative | null,
  initiatives: readonly AdminInitiative[],
) {
  const chain =
    selected === null ? [] : initiativeChain(selected.id, initiatives);

  const reads = useRosters(chain.map((item) => item.id));
  const [own, ...above] = reads;
  const roster = own?.data ?? null;

  const ancestors: AncestorRoster[] = chain.slice(1).flatMap((item, index) => {
    const read = above[index]?.data;

    return read === undefined ? [] : [{ initiative: item, roster: read }];
  });

  const failed = reads.find(
    (read) => read.data === undefined && read.error !== null,
  );

  const error = failed === undefined ? null : toApiError(failed.error);

  const ownError =
    own?.status === "error" && own.data === undefined
      ? toApiError(own.error)
      : null;

  return {
    chain,
    roster,
    ancestors,
    rows:
      roster !== null && ancestors.length === chain.length - 1
        ? accessRows(roster, ancestors)
        : null,
    error,
    /** No roster route (an API before rosters): its read is a 404. */
    unavailable: ownError?.kind === "notFound",
    /** Changes when the selected roster changes, not on every refresh. */
    readKey: roster?.version ?? 0,
  };
}

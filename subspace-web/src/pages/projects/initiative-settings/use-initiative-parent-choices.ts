import { useInitiatives } from "@/integrations/initiatives/queries.ts";
import { possibleParents } from "@/lib/initiative-hierarchy.ts";

import type { InitiativeDetail } from "@/integrations/initiatives/types.ts";

export function useInitiativeParentChoices(
  initiative: InitiativeDetail,
  parentId: string | null,
) {
  const directory = useInitiatives({ fresh: true, includeArchived: true });
  const parents = possibleParents(initiative, directory.data ?? []);

  const existingParent = directory.data?.find(
    ({ id }) => id === initiative.parentId,
  );

  const unavailable =
    parentId !== null && !parents.some(({ id }) => id === parentId);

  return { directory, parents, existingParent, unavailable };
}

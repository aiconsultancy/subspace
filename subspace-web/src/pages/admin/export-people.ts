import { peopleCsv, peopleCsvName } from "@/integrations/admin/roster.ts";
import { saveBlob } from "@/lib/files/blob-sources.ts";

import type { InitiativeName } from "@/integrations/admin/roster.ts";
import type { PersonRow } from "@/integrations/admin/types.ts";

/** Downloads the People list as `subspace-people-<date>.csv`. */
export function exportPeople(
  rows: readonly PersonRow[],
  initiatives: readonly InitiativeName[],
  adminIds: ReadonlySet<string>,
) {
  saveBlob(
    new Blob([peopleCsv(rows, initiatives, adminIds)], {
      type: "text/csv;charset=utf-8",
    }),
    peopleCsvName(new Date()),
  );
}

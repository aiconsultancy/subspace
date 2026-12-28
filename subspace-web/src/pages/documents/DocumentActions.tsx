import { FavouriteButton } from "./FavouriteButton.tsx";
import { UnarchiveButton } from "./UnarchiveButton.tsx";

import type { UnarchiveButtonProps } from "./UnarchiveButton.tsx";

/** What a document offers wherever it shows: its star, and Unarchive while it is archived. */
export function DocumentActions({
  document,
  inRow = false,
}: UnarchiveButtonProps) {
  return (
    <>
      <FavouriteButton document={document} />
      <UnarchiveButton document={document} inRow={inRow} />
    </>
  );
}

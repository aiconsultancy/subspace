/** The documents that each person keeps as favourites, in their own order. */
import { launchGuideId, mobilePlanId } from "./documents.ts";
import { people } from "./people.ts";
import { webDocumentIds } from "./web/ids.ts";

export const documentFavourites: Readonly<Record<string, readonly string[]>> = {
  [people.ada.id]: [webDocumentIds.billing, launchGuideId, mobilePlanId],
  // Noor has left the Mobile client, so its plan no longer shows for them.
  [people.noor.id]: [mobilePlanId, webDocumentIds.supportGuide],
};

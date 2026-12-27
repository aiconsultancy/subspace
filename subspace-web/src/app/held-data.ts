import { createChatDrafts } from "@/integrations/chat/drafts.ts";

import { createCatalogueTrail } from "./access-reads.ts";
import { createAccessResets } from "./access-resets.ts";

import type { AccessResets } from "./access-resets.ts";

/** What the app holds for a person outside the query cache, and what ends it. */
export interface HeldData {
  /** Forget data held under old access; see `access-resets.ts`. */
  readonly accessResets: AccessResets;
  /**
   * Forget what belongs to the person's session, such as files still being
   * sent: these run when a session ends or a different account signs in,
   * but not on an access change.
   */
  readonly sessionResets: AccessResets;
  readonly catalogueTrail: ReturnType<typeof createCatalogueTrail>;
  /** Messages being written in the fleets' channels. */
  readonly chatDrafts: ReturnType<typeof createChatDrafts>;
}

export function createHeldData(): HeldData {
  const accessResets = createAccessResets();
  const sessionResets = createAccessResets();
  const catalogueTrail = createCatalogueTrail();
  const chatDrafts = createChatDrafts();

  accessResets.register(catalogueTrail.clear);
  sessionResets.register(chatDrafts.clear);

  return { accessResets, sessionResets, catalogueTrail, chatDrafts };
}

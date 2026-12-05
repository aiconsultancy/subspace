/** Test helper: renders content signed in, with the sample keys resolved. */
import { RefResolverContext } from "@/integrations/refs/queries.ts";
import { sampleAttachments } from "@/mocks/fixtures/files.ts";
import { sampleRefResolver } from "@/mocks/fixtures/files-refs.ts";
import { renderWithProviders } from "@/test/render.tsx";
import { createTestServices, signInAs } from "@/test/services.ts";

import { attachmentFile } from "./types.ts";

import type { ReactNode } from "react";

/** Renders `ui` in a `main`, signed in as the admin, with the sample resolver. */
export async function renderContent(ui: ReactNode) {
  const services = createTestServices();

  await signInAs(services);

  return renderWithProviders(
    <RefResolverContext value={sampleRefResolver}>
      <main>{ui}</main>
    </RefResolverContext>,
    services,
  );
}

/** The sample project's attachments as file tiles. */
export function sampleTileFiles() {
  return sampleAttachments().map((attachment) => attachmentFile(attachment));
}

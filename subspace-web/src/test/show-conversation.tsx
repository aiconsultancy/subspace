import { AppProviders } from "@/app/AppProviders.tsx";
import { RefResolverContext } from "@/integrations/refs/queries.ts";
import { sampleRefResolver } from "@/mocks/fixtures/files-refs.ts";

import { LiveConversation } from "./LiveConversation.tsx";
import { renderWithRouter } from "./router.tsx";
import { createTestServices, signInAs } from "./services.ts";

import type { OpenedConversation } from "./chat.ts";
import type { LiveConversationProps } from "./LiveConversation.tsx";

/** Renders what `children` makes of the conversation, now and as it changes. */
export async function showConversation(
  opened: OpenedConversation,
  children: LiveConversationProps["children"],
  path?: string,
) {
  const services = createTestServices();

  await signInAs(services);

  const shown = await renderWithRouter(
    <AppProviders services={services}>
      <RefResolverContext value={sampleRefResolver}>
        <main>
          <LiveConversation opened={opened}>{children}</LiveConversation>
        </main>
      </RefResolverContext>
    </AppProviders>,
    path,
  );

  return { ...shown, services };
}

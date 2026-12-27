import { AppProviders } from "@/app/AppProviders.tsx";
import { RefResolverContext } from "@/integrations/refs/queries.ts";
import { sampleRefResolver } from "@/mocks/fixtures/files-refs.ts";

import { LiveConversation } from "./live-conversation.tsx";
import { renderWithRouter } from "./router.tsx";
import { createTestServices, signInAs } from "./services.ts";

import type { OpenedConversation } from "./chat.ts";
import type { LiveConversationProps } from "./live-conversation.tsx";

/** Renders what `children` makes of the conversation, now and as it changes. */
export async function showConversation(
  opened: OpenedConversation,
  children: LiveConversationProps["children"],
  path?: string,
) {
  const services = createTestServices();
  const { fleet, channel, chat } = opened.read();

  await signInAs(services);

  return renderWithRouter(
    <AppProviders services={services}>
      <RefResolverContext value={sampleRefResolver}>
        <main>
          <LiveConversation fleet={fleet} channel={channel} chat={chat}>
            {children}
          </LiveConversation>
        </main>
      </RefResolverContext>
    </AppProviders>,
    path,
  );
}

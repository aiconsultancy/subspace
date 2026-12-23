import { HostName } from "@microsoft/teams-js";
import type { app, authentication, pages } from "@microsoft/teams-js";
import { createApiClient } from "@/lib/api/client.ts";
import { AuthenticationRequiredError } from "@/lib/auth/adapter.ts";
import { applyTheme } from "@/lib/theme.ts";
import { readBoolean } from "@/lib/search-params.ts";

export interface TeamsHost {
  readonly app: Pick<
    typeof app,
    "getContext" | "initialize" | "registerOnThemeChangeHandler"
  >;
  readonly authentication: Pick<typeof authentication, "getAuthToken">;
  readonly pages: {
    readonly config: Pick<
      typeof pages.config,
      "setConfig" | "setValidityState" | "registerOnSaveHandler"
    >;
  };
}

function hostTheme(theme: string) {
  applyTheme(theme === "dark" || theme === "contrast" ? "dark" : "light");
}

async function chat(app: TeamsHost["app"]) {
  const context = await app.getContext();
  const { name } = context.app.host;

  if (
    (name !== HostName.teams && name !== HostName.teamsModern) ||
    context.channel ||
    context.meeting ||
    !context.chat?.id ||
    !context.user?.id
  )
    throw new AuthenticationRequiredError();

  return {
    chatId: context.chat.id,
    userId: context.user.id,
    theme: context.app.theme,
  };
}

function configure(pages: TeamsHost["pages"]) {
  const contentUrl = new URL("/teams-files.html", globalThis.location.origin)
    .href;

  pages.config.registerOnSaveHandler((event) => {
    async function save() {
      try {
        await pages.config.setConfig({
          entityId: "project-files",
          contentUrl,
          suggestedDisplayName: "Project files",
        });
        event.notifySuccess();
      } catch {
        event.notifyFailure("Teams could not save the Project files tab.");
      }
    }

    void save();
  });
  pages.config.setValidityState(true);
}

/** Teams supplies the chat context. Only the API can authorise a project for it. */
export async function connectTab({ app, authentication, pages }: TeamsHost) {
  await app.initialize();
  const current = await chat(app);
  hostTheme(current.theme);
  app.registerOnThemeChangeHandler(hostTheme);

  if (
    readBoolean(new URL(globalThis.location.href).searchParams.get("configure"))
  ) {
    configure(pages);

    return;
  }

  const api = createApiClient({
    getAccessToken: async () => {
      try {
        const active = await chat(app);

        if (
          active.chatId === current.chatId &&
          active.userId === current.userId
        ) {
          const token = await authentication.getAuthToken();

          if (token) return token;
        }
      } catch {
        // The SDK may supply account details in an error. Never surface those.
      }

      throw new AuthenticationRequiredError();
    },
  });

  return { api, chatId: current.chatId };
}

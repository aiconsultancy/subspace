import { notifyManager } from "@tanstack/react-query";
import { act, screen } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { projectKeys } from "@/integrations/projects/keys.ts";
import { rememberProject } from "@/integrations/projects/selection.ts";
import { readableProjects } from "@/mocks/scope.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const directoryPath = "*/api/v1/projects";

function archiveEveryProject() {
  server.use(
    http.get(directoryPath, () =>
      HttpResponse.json({
        items: readableProjects().map((project) => ({
          ...project,
          archived: true,
        })),
      }),
    ),
  );
}

/** Until the page was told of everything the reads did so far. */
async function told() {
  const { promise, resolve } = Promise.withResolvers<undefined>();

  notifyManager.schedule(() => {
    resolve(undefined);
  });
  await promise;
}

describe.each([
  ["All projects is saved", () => rememberProject("all")],
  ["every project is archived", archiveEveryProject],
])("Needs you for a contributor, when %s", (_, prepare) => {
  async function openMention() {
    prepare();
    const { services } = await renderApp("/", { persona: "many-projects" });

    const mention = await screen.findByRole("link", {
      name: /^Mention · PLAT-31/u,
    });

    mention.focus();

    return {
      mention,
      refresh: async () => {
        await services.queryClient.invalidateQueries({
          queryKey: projectKeys.directory,
        });
        await told();
      },
    };
  }

  it("keeps its rows and the focus while the projects are read again", async () => {
    const { mention, refresh } = await openMention();
    const started = Promise.withResolvers<undefined>();
    const held = Promise.withResolvers<undefined>();
    let refreshed = Promise.resolve();

    server.use(
      http.get(directoryPath, async () => {
        started.resolve(undefined);
        await held.promise;

        return undefined;
      }),
    );
    await act(async () => {
      refreshed = refresh();
      await started.promise;
      await told();
    });
    expect(mention).toHaveFocus();

    await act(async () => {
      held.resolve(undefined);
      await refreshed;
    });
    expect(mention).toHaveFocus();
  });

  it("keeps its rows and the focus when that read fails", async () => {
    const { mention, refresh } = await openMention();

    server.use(
      http.get(directoryPath, () => new HttpResponse(null, { status: 503 })),
    );
    await act(refresh);

    expect(mention).toHaveFocus();
  });

  it("stays when another tab chooses a project and the projects are read again", async () => {
    const { mention, refresh } = await openMention();

    rememberProject("PLAT");
    await act(refresh);

    expect(mention).toHaveFocus();
  });
});

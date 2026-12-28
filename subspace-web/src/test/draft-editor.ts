/** Helpers for tests of the draft editor. */
import { act, fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { delay, http } from "msw";

import { projectKeys } from "@/integrations/projects/keys.ts";
import { architectureId } from "@/mocks/fixtures/documents.ts";
import { replace } from "@/mocks/handlers/documents-store.ts";
import { server } from "./msw-server.ts";
import { renderApp } from "./render.tsx";

export const field = () =>
  screen.getByRole("textbox", { name: "Markdown content" });

/** Clicks the button with this name once it shows. */
export async function click(name: string) {
  await userEvent.click(await screen.findByRole("button", { name }));
}

/** Opens the editor, by default on the architecture document, and counts the saves that it sends. */
export async function openEditor(
  path = `/projects/PLAT/documents/${architectureId}`,
) {
  const saves: string[] = [];

  server.use(
    http.put("*/document-drafts/*/*", ({ request }) => {
      saves.push(request.url);
    }),
  );

  const app = await renderApp(path);

  await click("Edit document");
  await screen.findByRole("textbox", { name: "Markdown content" });

  return { ...app, saves };
}

/** Writes the text, and leaves the saving to the editor. */
export async function write(value: string) {
  fireEvent.change(field(), { target: { value } });
  await act(async () => {
    await delay(1100);
  });
}

/** The reads and saves of the draft from here on. */
export function draftCalls() {
  const calls: string[] = [];

  server.use(
    http.all("*/document-drafts/*/*", ({ request }) => {
      calls.push(request.method);
    }),
  );

  return calls;
}

/**
 * Someone else archives the document or brings it back, and the page reads it
 * again: with `everything` that it holds, or alone, as it does every minute.
 */
export async function archiveElsewhere(
  { services }: Awaited<ReturnType<typeof renderApp>>,
  archivedAt: string | null,
  everything = true,
) {
  replace(architectureId, { archivedAt });
  await act(async () => {
    await services.queryClient.invalidateQueries(
      everything ? {} : { queryKey: projectKeys.perProject },
    );
  });
}

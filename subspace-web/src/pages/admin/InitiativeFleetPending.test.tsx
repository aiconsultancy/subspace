import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import { initiativeIds } from "@/mocks/fixtures/people.ts";
import { mockInitiativeDetail } from "@/mocks/handlers/admin.ts";
import { renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";

type User = ReturnType<typeof userEvent.setup>;

const cases = [
  {
    endpoint: "fleets",
    button: "Save fleets",
    edit: async (user: User) => {
      const fleet = await screen.findByRole("checkbox", {
        name: "Training fleet",
      });

      await waitFor(() => expect(fleet).toBeEnabled());
      await user.click(fleet);
    },
  },
  {
    endpoint: "repositories",
    button: "Add repository",
    edit: async (user: User) => {
      const name = await screen.findByRole("textbox", {
        name: "GitHub repository",
      });

      await waitFor(() => expect(name).toBeEnabled());
      await user.type(name, "example/tools");
    },
  },
];

describe("fleet and repository settings on access recheck", () => {
  it.each(cases)(
    "keeps a $endpoint write pending across the refresh",
    async ({ endpoint, button, edit }) => {
      const user = userEvent.setup();
      const id = initiativeIds.platform;
      const path = `/initiatives/${id}`;
      const finishWrite = Promise.withResolvers<void>();
      const finishRecheck = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const bodies: unknown[] = [];

      onTestFinished(() => {
        finishWrite.resolve();
        finishRecheck.resolve();
      });

      const { live } = await renderLive(path);
      await user.click(
        await screen.findByRole("button", { name: "Initiative settings" }),
      );

      await edit(user);
      // Wait for the project stream. The initial access-only stream can
      // still report live after it has been aborted for the handover.
      await waitFor(() => expect(live.watched()).toContain("PLAT"));
      server.use(
        http.put(`*/api/v1${path}/${endpoint}`, async ({ request }) => {
          bodies.push(await request.json());
          started.resolve();
          await finishWrite.promise;

          return HttpResponse.json(
            { detail: "Write failed." },
            { status: 503 },
          );
        }),
        http.get(`*/api/v1${path}`, async () => {
          await finishRecheck.promise;
        }),
      );

      await user.click(screen.getByRole("button", { name: button }));
      await started.promise;
      act(() => live.accessChanged());
      await screen.findByText("Loading initiative");
      finishRecheck.resolve();
      await screen.findByRole("checkbox", {
        name: "Fleet checkout for marsh/tracker",
      });

      const submit = screen.getByRole("button", { name: button });

      expect(submit).toBeDisabled();
      await user.click(submit);
      finishWrite.resolve();
      await screen.findByText("Write failed.");
      await waitFor(() => expect(submit).toBeEnabled());
      expect(bodies).toMatchObject([
        { version: mockInitiativeDetail(id)?.version },
      ]);
    },
  );
});

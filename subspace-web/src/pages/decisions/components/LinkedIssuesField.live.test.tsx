import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";

import { issueIdOf } from "@/mocks/fixtures/issues.ts";
import { openSession } from "@/test/live-session.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderWithProviders } from "@/test/render.tsx";

import { LinkedIssuesField } from "./LinkedIssuesField.tsx";

import type { LinkedIssuesFieldProps } from "./LinkedIssuesField.tsx";

describe("an issue that is looked up for a decision", () => {
  it.each([
    { changed: "PLAT-31", title: "New title", reads: 2 },
    { changed: "PLAT-3", title: "Old title", reads: 1 },
  ])(
    "gets the title $title when $changed changes meanwhile",
    async ({ changed, title, reads }) => {
      const { body } = await call<object>("/issues/PLAT-31");
      const { stream, ...services } = await openSession();
      const answers: (() => void)[] = [];
      const titles = ["Old title"];

      server.use(
        http.get("*/api/v1/issues/PLAT-31", async () => {
          const answer = { ...body, title: titles.at(-1) };
          const { promise, resolve } = Promise.withResolvers<undefined>();

          answers.push(() => {
            resolve(undefined);
          });
          await promise;

          return HttpResponse.json(answer);
        }),
      );
      const onChange = vi.fn<LinkedIssuesFieldProps["onChange"]>();

      renderWithProviders(
        <LinkedIssuesField
          issues={[]}
          onChange={onChange}
          error={undefined}
          disabled={false}
        />,
        services,
      );
      await userEvent.type(
        screen.getByRole("textbox", { name: "Linked issues" }),
        "PLAT-31{Enter}",
      );
      await vi.waitFor(() => {
        expect(answers).toHaveLength(1);
      });

      titles.push("New title");
      stream.change("PLAT", issueIdOf(changed), changed);
      answers[0]?.();
      await vi.waitFor(() => {
        expect(answers).toHaveLength(reads);
      });
      answers.at(-1)?.();

      await vi.waitFor(() => {
        expect(onChange).toHaveBeenCalledWith([
          expect.objectContaining({ identifier: "PLAT-31", title }),
        ]);
      });
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(answers).toHaveLength(reads);
    },
  );
});

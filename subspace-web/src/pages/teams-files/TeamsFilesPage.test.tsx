import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { createApiClient } from "@/lib/api/client.ts";
import { server } from "@/test/msw-server.ts";
import { renderWithProviders } from "@/test/render.tsx";
import { TeamsFilesPage } from "./TeamsFilesPage.tsx";

const endpoint = "*/api/v1/teams/project-files";
const chatId = "19:example@thread.v2";

const file = {
  fileName: "brief.md",
  reference: "ATT-AAAAAAAAQACAAAAAAAsAAQ",
  contentType: "text/markdown",
  sizeBytes: 18,
  createdAt: "2026-03-19T13:42:00Z",
};

function show() {
  let count = 0;

  const api = createApiClient({
    getAccessToken: async () => `example-${++count}`,
  });

  return renderWithProviders(<TeamsFilesPage api={api} chatId={chatId} />);
}

describe("Teams project files", () => {
  it("reads personal uploads using fresh credentials and paginates without exposing credentials in the URL", async () => {
    const user = userEvent.setup();
    const requests: Request[] = [];

    const pages = [
      { items: [file], nextCursor: "next page" },
      {
        items: [
          {
            ...file,
            reference: "ATT-AAAAAAAAQACAAAAAAAsAAg",
            fileName: "agenda.md",
          },
        ],
        nextCursor: null,
      },
    ];

    server.use(
      http.get(endpoint, ({ request }) => {
        requests.push(request);

        return HttpResponse.json({ project: "NAV", ...pages.shift() });
      }),
    );
    const { container } = show();
    await user.click(await screen.findByRole("button", { name: "Show more" }));
    await user.click(
      await screen.findByRole("button", {
        name: "Copy reference for agenda.md",
      }),
    );
    await expect(globalThis.navigator.clipboard.readText()).resolves.toBe(
      "ATT-AAAAAAAAQACAAAAAAAsAAg",
    );
    expect(
      requests.map((request) => request.headers.get("authorization")),
    ).toStrictEqual(["Bearer example-1", "Bearer example-2"]);
    expect(
      requests.map((request) =>
        Object.fromEntries(new URL(request.url).searchParams),
      ),
    ).toStrictEqual([{ chatId }, { chatId, cursor: "next page" }]);
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("requires explicit confirmation and keeps a refused file for correction without retrying", async () => {
    const user = userEvent.setup();
    let writes = 0;
    server.use(
      http.get(endpoint, () =>
        HttpResponse.json({ project: "NAV", items: [], nextCursor: null }),
      ),
      http.post(endpoint, () => {
        writes += 1;

        return HttpResponse.json({}, { status: 503 });
      }),
    );
    show();
    const choose = await screen.findByRole("button", { name: "Choose file" });
    await user.click(choose);
    const input = screen.getByLabelText("Project attachment");
    await user.upload(input, new File([""], "brief.md"));
    await expect(screen.findByRole("alert")).resolves.toHaveTextContent(
      "empty",
    );
    expect(
      screen.getByRole("button", { name: "Upload to project" }),
    ).toBeDisabled();
    await user.upload(input, new File(["# Brief"], "brief.md"));
    expect(writes).toBe(0);
    await user.click(screen.getByRole("button", { name: "Upload to project" }));
    await screen.findByRole("alert");
    expect(writes).toBe(1);
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
  });

  it("keeps a viewer's list when only the upload was refused", async () => {
    const user = userEvent.setup();
    let reads = 0;
    server.use(
      http.get(endpoint, () => {
        reads += 1;

        return HttpResponse.json({
          project: "NAV",
          items: [file],
          nextCursor: null,
        });
      }),
      http.post(endpoint, () => HttpResponse.json({}, { status: 403 })),
    );
    show();
    const input = await screen.findByLabelText("Project attachment");
    await user.upload(input, new File(["# Notes"], "notes.md"));
    await user.click(screen.getByRole("button", { name: "Upload to project" }));
    await screen.findByRole("alert");
    expect(reads).toBe(2);
    expect(
      screen.getByRole("button", { name: "Copy reference for brief.md" }),
    ).toBeEnabled();
  });

  it("hides the previous list when refresh reports revoked access", async () => {
    const user = userEvent.setup();
    server.use(
      http.get(endpoint, () =>
        HttpResponse.json({ project: "NAV", items: [file], nextCursor: null }),
      ),
    );
    show();

    const copy = await screen.findByRole("button", {
      name: "Copy reference for brief.md",
    });

    server.use(
      http.get(endpoint, () => HttpResponse.json({}, { status: 403 })),
    );
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => {
      expect(copy).not.toBeInTheDocument();
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Not allowed");
  });
});

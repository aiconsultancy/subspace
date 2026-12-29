import { act, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { issueKeys } from "@/integrations/issues/keys.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { IssueDesign } from "@/integrations/issues/types.ts";

const decision = "/decisions/D-00041-PLAT";
const designs = "*/api/v1/issues/:issue/documents";
const revision = "*/api/v1/documents/:document/revisions/:number";
const images = "*/api/v1/issues/:issue/images";

function gallery() {
  return within(screen.getByRole("region", { name: "Design screenshots" }));
}

async function newerDesign() {
  const { body } = await call<IssueDesign>("/documents/PLAT-DOC-4");

  server.use(
    http.get(designs, () =>
      HttpResponse.json({
        items: [
          {
            ...body,
            revision: 6,
            archived: true,
            archivedAt: "2026-12-03T11:00:00Z",
          },
        ],
        nextCursor: null,
      }),
    ),
  );

  return body;
}

describe("Design decisions", { timeout: 30_000 }, () => {
  it("only requests the pinned revision on an archived design with a newer version", async () => {
    const design = await newerDesign();
    const requested: string[] = [];

    server.use(
      http.get(revision, ({ params }) => {
        requested.push(
          `${String(params["document"])}/${String(params["number"])}`,
        );

        return undefined;
      }),
    );

    await renderApp(decision);
    await screen.findByRole("button", { name: /^sessions\.png,/u });
    expect(requested).toStrictEqual([`${design.id}/5`]);
    expect(gallery().getByRole("alert")).toHaveTextContent("archived");
    expect(gallery().getByRole("note")).toHaveTextContent(
      "A newer design exists at revision 6",
    );
    expect(gallery().queryByRole("combobox")).toBeNull();
  });

  it("drops the cached images when their read is refused", async () => {
    const design = await newerDesign();
    const { services } = await renderApp(decision);

    await screen.findByRole("button", { name: /^sessions\.png,/u });
    server.use(http.get(images, () => new HttpResponse(null, { status: 403 })));
    await act(async () =>
      services.queryClient.invalidateQueries({
        queryKey: issueKeys.images(design.issueId),
      }),
    );
    await expect(
      gallery().findByText(/screenshots unavailable/u),
    ).resolves.toBeVisible();
    expect(gallery().queryByRole("list")).toBeNull();
  });

  it("clears the pinned gallery when the design list is refused", async () => {
    const { body } = await call<IssueDesign>("/documents/PLAT-DOC-4");
    const { services } = await renderApp(decision);

    await screen.findByRole("button", { name: /^sessions\.png,/u });
    server.use(
      http.get(designs, () => new HttpResponse(null, { status: 403 })),
    );
    await act(async () =>
      services.queryClient.invalidateQueries({
        queryKey: issueKeys.designs(body.issueId),
      }),
    );
    await expect(
      gallery().findByText("The design for revision 5 is unavailable."),
    ).resolves.toBeVisible();
    expect(gallery().queryByRole("list")).toBeNull();
  });

  it("does not substitute a different document with the same reference", async () => {
    const { body } = await call<IssueDesign>("/documents/PLAT-DOC-4");

    server.use(
      http.get(designs, () =>
        HttpResponse.json({
          items: [{ ...body, id: "00000000-0000-4000-8000-000000000033" }],
          nextCursor: null,
        }),
      ),
    );
    await renderApp(decision);
    await expect(
      screen.findByText("The design for revision 5 is unavailable."),
    ).resolves.toBeVisible();
    expect(gallery().queryByRole("list")).toBeNull();
  });

  it.each([404, 200])(
    "refuses a missing or mismatched pinned snapshot (%i)",
    async (status) => {
      await newerDesign();
      server.use(
        http.get(revision, () =>
          HttpResponse.json(
            {
              number: 6,
              content:
                "![later](subspace-media:00000000-0000-4000-8000-00000000f114)",
            },
            { status },
          ),
        ),
      );
      await renderApp(decision);
      await expect(
        screen.findByText("Screenshots for revision 5 are unavailable."),
      ).resolves.toBeVisible();
      expect(gallery().queryByRole("list")).toBeNull();
    },
  );
});

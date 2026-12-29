import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { issueImageUrls } from "@/lib/markdown/markdown-parser.ts";
import { designImages, sampleAttachments } from "@/mocks/fixtures/files.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const revision = "*/api/v1/documents/:document/revisions/:number";

const draft = designImages.find(
  (image) => image.fileName === "sessions-draft.png",
);

const detail = designImages.find(
  (image) => image.fileName === "session-detail.png",
);

if (!draft || !detail) throw new Error("Missing fixtures");

function gallery() {
  return within(screen.getByRole("region", { name: "Design screenshots" }));
}

describe("Design screenshots", { timeout: 30_000 }, () => {
  it("opens the newest round, keeps other files and limits the viewer to the chosen revision", async () => {
    const user = userEvent.setup();

    server.use(
      http.get("*/api/v1/issues/:issue/attachments", () =>
        HttpResponse.json({
          items: sampleAttachments("MOB"),
          nextCursor: null,
        }),
      ),
    );

    await renderApp("/issues/PLAT-12");

    const first = await screen.findByRole("button", {
      name: /^sessions\.png,/u,
    });

    const region = screen.getByRole("region", { name: "Design screenshots" });
    const picker = gallery().getByRole("combobox", { name: "Design round" });

    expect(
      screen.getByRole("button", { name: /^store-listing\.png,/u }),
    ).toBeVisible();
    await expect(axe(region)).resolves.toHaveNoViolations();
    await user.click(first);
    await user.keyboard("{ArrowRight}");
    await screen.findByRole("dialog", { name: "session-detail.png" });
    await user.keyboard("{Escape}");
    await user.selectOptions(picker, "4");
    await gallery().findByRole("button", { name: /^sessions-draft\.png,/u });
    expect(gallery().getAllByRole("listitem")).toHaveLength(1);
    expect(gallery().getByRole("link")).toHaveAttribute(
      "href",
      "/documents/PLAT-DOC-4?revision=4",
    );
  });

  it("does not keep previous images on an empty revision", async () => {
    const user = userEvent.setup();

    await renderApp("/issues/PLAT-12");
    await screen.findByRole("button", { name: /^sessions\.png,/u });
    const picker = gallery().getByRole("combobox", { name: "Design round" });

    expect(picker).toHaveValue("5");
    await user.selectOptions(picker, "2");
    await expect(
      gallery().findByText(/No issue screenshots/u),
    ).resolves.toBeVisible();
    expect(gallery().queryByRole("list")).toBeNull();
  });

  it("shows a partial gallery in document order without substituting unrelated images", async () => {
    server.use(
      http.get(revision, () =>
        HttpResponse.json({
          number: 5,
          content: `![detail](nett-media:${detail.id}) ![draft](/api/v1/issues/media/${draft.id}) ![missing](subspace-media:00000000-0000-4000-8000-000000000033)`,
        }),
      ),
    );
    await renderApp("/decisions/D-00041-PLAT");
    await screen.findByRole("button", { name: /^session-detail\.png,/u });
    expect(gallery().getByRole("alert")).toHaveTextContent("1 of 3");
    expect(
      gallery()
        .getAllByRole("button")
        .map((button) => button.title),
    ).toStrictEqual([detail.fileName, draft.fileName]);
  });

  it("keeps image attachments visible if the managed image list is unavailable", async () => {
    const attachments = sampleAttachments("MOB");
    const [file] = attachments;

    server.use(
      http.get(revision, () =>
        HttpResponse.json({
          number: 5,
          content: `![attachment](${file?.url}) ![managed](subspace-media:${draft.id})`,
        }),
      ),
      http.get(
        "*/api/v1/issues/:issue/images",
        () => new HttpResponse(null, { status: 404 }),
      ),
      http.get("*/api/v1/issues/:issue/attachments", () =>
        HttpResponse.json({
          items: attachments,
          nextCursor: null,
        }),
      ),
    );
    await renderApp("/decisions/D-00041-PLAT");
    await screen.findByRole("button", { name: /^store-listing\.png,/u });
    await expect(gallery().findByRole("alert")).resolves.toHaveTextContent(
      "1 of 2",
    );
  });

  it("does not treat links, code, duplicates or remote images as screenshots", () => {
    const id = "00000000-0000-4000-8000-000000000034";
    const path = `/api/v1/issues/media/${id}`;

    expect(
      issueImageUrls(
        [
          "[file](/api/v1/issues/attachments/unrelated)",
          "    ![code](/api/v1/issues/media/wrong)",
          "![remote](https://example.test/a.png)",
          `![one](subspace-media:${id})`,
          `![two](${path})`,
        ].join("\n\n"),
      ),
    ).toStrictEqual([path]);
  });
});

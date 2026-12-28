import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { architectureId } from "@/mocks/fixtures/documents.ts";
import { linkElsewhere, linkedTitles } from "@/test/linked-documents.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const launchGuide = "Launch guide for teams that move to the new platform";
const checklist = { name: /^Release checklist/u };
const linkOne = { name: "Link 1 document" };

/** Opens an issue and its picker, once the picker shows what there is to link. */
async function openPicker(issue = "PLAT-10") {
  const user = userEvent.setup();

  await renderApp(`/issues/${issue}`);
  await user.click(
    await screen.findByRole("button", { name: "Link documents" }),
  );

  const dialog = within(
    await screen.findByRole("dialog", { name: `Link documents to ${issue}` }),
  );

  await dialog.findByRole("list", { name: "Documents" });

  return {
    user,
    dialog,
    search: dialog.getByRole("searchbox", { name: "Search documents" }),
  };
}

async function closed() {
  await waitFor(() => {
    expect(screen.queryByRole("dialog")).toBeNull();
  });
}

describe("the document picker", () => {
  it("shows each document's type and home, newest first, without archived ones", async () => {
    const { dialog, search } = await openPicker();

    expect(search).toHaveFocus();
    expect(screen.getByRole("dialog")).toHaveAccessibleDescription(
      /^Linking does not share a document\./u,
    );
    expect(
      dialog.getAllByRole("listitem").map((row) => row.textContent),
    ).toStrictEqual([
      "Receipts that do not arriveRunbook, WEB · Customer portal",
      "The same words in PortugueseWEB · Customer portal",
      "What the invoice says when a customer changes plan twice in the same monthWEB · Customer portal",
      "Part-month chargesRunbook, WEB · Customer portal",
      "How the sum is worked outArchitecture, WEB · Customer portal",
      "Platform API architectureArchitecture, PLAT · Platform API",
      "Who can approve a refundWEB · Customer portal",
      "When to give a credit noteWEB · Customer portal",
      "Refunds and credit notesWEB · Customer portal",
      `${launchGuide}Runbook, Platform launch initiative`,
      "Release checklistPLAT · Platform API",
      "Billing questions: a guide for supportRunbook, WEB · Customer portal",
      "Mobile release planMOB · Mobile app",
      "Launch principlesPlatform launch initiative",
      "Customer portal briefWEB · Customer portal",
      "How billing fits togetherArchitecture, WEB · Customer portal",
    ]);
    expect(
      dialog.getByRole("button", { name: "Link documents" }),
    ).toBeDisabled();
    await expect(axe(screen.getByRole("dialog"))).resolves.toHaveNoViolations();
  });

  it("finds documents by their text and links several in one request", async () => {
    const writes: string[] = [];

    server.events.on("request:start", ({ request }) => {
      writes.push(`${request.method} ${new URL(request.url).pathname}`);
    });

    const { user, dialog, search } = await openPicker();

    await user.type(search, "support rota{Enter}");
    await waitFor(() => {
      expect(dialog.getAllByRole("checkbox")).toHaveLength(1);
    });
    await user.click(dialog.getByRole("checkbox", checklist));

    // The tick stays while another search is on the screen.
    await user.clear(search);
    await user.type(search, "launch guide{Enter}");
    await user.click(
      await dialog.findByRole("checkbox", { name: /^Launch guide/u }),
    );
    await user.click(dialog.getByRole("button", { name: "Link 2 documents" }));
    await closed();

    await expect(linkedTitles()).resolves.toStrictEqual([
      launchGuide,
      "Release checklist",
    ]);
    expect(writes.filter((write) => write.endsWith("/add"))).toHaveLength(1);
    expect(
      screen.getByRole("button", { name: "Link documents" }),
    ).toHaveFocus();
  });

  it("shows the text around a match, with the words marked", async () => {
    const { user, dialog, search } = await openPicker();

    await user.type(search, "SUPPORT rota{Enter}");

    const words = await dialog.findByText("support rota");

    expect(words.tagName).toBe("MARK");
    expect(dialog.getByRole("listitem")).toHaveTextContent(
      "“- [ ] Load test the session store - [x] Agree the support rota - [x] Try the update stream behind the office proxy (PLAT-31) - [ ] Tell integrators when their…”",
    );
  });

  it("shows the documents already on the issue as linked", async () => {
    const { dialog } = await openPicker("PLAT-14");

    const linked = dialog.getByRole("checkbox", {
      name: /^Platform API architecture\s*Already linked$/u,
    });

    expect(linked).toBeChecked();
    expect(linked).toBeDisabled();
    expect(
      dialog.getByRole("button", { name: "Link documents" }),
    ).toBeDisabled();
  });

  it("keeps the choice through a conflict, and links it on the next try", async () => {
    const { user, dialog } = await openPicker();

    await user.click(dialog.getByRole("checkbox", checklist));
    await linkElsewhere("PLAT-10", architectureId);
    await user.click(dialog.getByRole("button", linkOne));
    await expect(dialog.findByRole("alert")).resolves.toHaveTextContent(
      "Someone else changed this issue. Your choice is kept, so you can try again.",
    );
    expect(dialog.getByRole("checkbox", checklist)).toBeChecked();
    expect(
      dialog.getByRole("checkbox", { name: /Already linked$/u }),
    ).toBeDisabled();

    await user.click(dialog.getByRole("button", linkOne));
    await closed();
    await expect(linkedTitles()).resolves.toStrictEqual([
      "Platform API architecture",
      "Release checklist",
    ]);
  });

  it("shows the API's own words when it refuses", async () => {
    const { user, dialog } = await openPicker();
    const words = "Unarchive a document before linking it.";

    server.use(
      http.post("*/api/v1/document-references/issue/:issue/add", () =>
        HttpResponse.json(
          {
            type: "about:blank",
            title: "Bad request",
            status: 400,
            detail: "The document contains invalid fields.",
            errors: { documentIds: [words] },
          },
          {
            status: 400,
            headers: { "Content-Type": "application/problem+json" },
          },
        ),
      ),
    );
    await user.click(dialog.getByRole("checkbox", checklist));
    await user.click(dialog.getByRole("button", linkOne));

    await expect(dialog.findByRole("alert")).resolves.toHaveTextContent(words);
  });

  it("says when nothing matches, and when the search failed", async () => {
    const { user, dialog, search } = await openPicker();

    await user.type(search, "no such words{Enter}");
    await expect(
      dialog.findByText("No matching documents"),
    ).resolves.toBeVisible();

    server.use(
      http.get(
        "*/api/v1/documents",
        () => new HttpResponse(null, { status: 500 }),
      ),
    );
    await user.type(search, " again{Enter}");
    await expect(
      dialog.findByRole("button", { name: "Try again" }),
    ).resolves.toBeVisible();
  });

  it("reads the next page on request, and stops at 50 ticks", async () => {
    const documents = Array.from({ length: 51 }, (_, index) => ({
      id: `00000000-0000-4000-8000-0000000007${String(index).padStart(2, "0")}`,
      title: `Page ${String(index)}`,
      home: null,
      documentType: null,
    }));

    server.use(
      http.get("*/api/v1/documents", ({ request }) => {
        const start = Number(new URL(request.url).searchParams.get("cursor"));

        return HttpResponse.json({
          items: documents.slice(start, start + 50),
          nextCursor: [null, "50"][Number(start === 0)],
        });
      }),
    );

    const { user, dialog } = await openPicker();

    await user.click(dialog.getByRole("button", { name: "Show more" }));

    const last = await dialog.findByLabelText("Page 50");

    act(() => {
      for (const { title } of documents.slice(0, 50))
        dialog.getByLabelText(title).click();
    });

    await expect(
      dialog.findByText("You can link up to 50 documents at once."),
    ).resolves.toBeVisible();
    expect(last).toBeDisabled();
    expect(
      dialog.getByRole("button", { name: "Link 50 documents" }),
    ).toBeEnabled();
  });
});

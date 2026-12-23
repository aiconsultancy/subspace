import { screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { detailOf } from "@/mocks/handlers/issues-shapes.ts";
import { rowKeys, storedIssue } from "@/test/issues.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const backlog = "/issues?project=PLAT&view=backlog";

function button(name: string) {
  return screen.findByRole("button", { name }, { timeout: 4000 });
}

function trackWrites() {
  const writes: string[] = [];

  server.events.on("request:start", ({ request }) => {
    if (request.method === "PATCH") writes.push(new URL(request.url).pathname);
  });

  return writes;
}

describe("Manual issue order", () => {
  it("moves a tracker and its nested rows past a neighbour by keyboard", async () => {
    const user = userEvent.setup();

    await renderApp(backlog, { persona: "contributor" });
    const up = await button("Move PLAT-20 up");

    up.focus();
    await user.keyboard("{Enter}");

    await waitFor(() => {
      expect(rowKeys()).toStrictEqual([
        "PLAT-20",
        "PLAT-21",
        "PLAT-22",
        "PLAT-6",
      ]);
      expect(up).toHaveAttribute("aria-disabled", "true");
    });
    expect(up).toHaveFocus();
    expect(storedIssue("PLAT-20")).toMatchObject({ version: 2, priority: 3 });
    expect(storedIssue("PLAT-6").version).toBe(1);
  });

  it("offers accessible controls only on visible roots of the backlog", async () => {
    const { container } = await renderApp(backlog);

    await expect(button("Move PLAT-6 up")).resolves.toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(
      screen.queryByRole("button", { name: "Move PLAT-21 up" }),
    ).not.toBeInTheDocument();

    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("moves siblings without changing project order", async () => {
    const user = userEvent.setup();
    const { container } = await renderApp("/issues/PLAT-20");
    const down = await button("Move PLAT-21 down");

    await expect(axe(container)).resolves.toHaveNoViolations();
    await user.click(down);

    await waitFor(() => {
      expect(rowKeys().slice(0, 2)).toStrictEqual(["PLAT-22", "PLAT-21"]);
    });
    expect(storedIssue("PLAT-21")).toMatchObject({
      version: 2,
      projectRank: 21,
    });
    expect(down).toHaveFocus();
  });

  it("refreshes the extended child list when the detail only embeds one row", async () => {
    server.use(
      http.get("*/api/v1/issues/PLAT-20", () => {
        const detail = detailOf(storedIssue("PLAT-20"));

        return HttpResponse.json({
          ...detail,
          children: {
            items: detail.children?.items.slice(0, 1),
            nextCursor: "more",
          },
        });
      }),
    );
    const user = userEvent.setup();

    await renderApp("/issues/PLAT-20");
    await user.click(await button("Move PLAT-22 up"));
    await waitFor(() => {
      expect(rowKeys().slice(0, 2)).toStrictEqual(["PLAT-22", "PLAT-21"]);
    });
  });

  it("keeps the conflict visible if a tracker has left the backlog", async () => {
    const user = userEvent.setup();

    await renderApp(backlog);
    const up = await button("Move PLAT-20 up");
    const issue = storedIssue("PLAT-20");

    issue.stateId = storedIssue("PLAT-1").stateId;
    issue.version += 1;
    await user.click(up);

    await expect(screen.findByRole("alert")).resolves.toHaveTextContent(
      "PLAT-20 changed before your move",
    );
    expect(rowKeys()).not.toContain("PLAT-20");
  });

  it("reloads a stale version and needs another click to retry", async () => {
    const user = userEvent.setup();
    const writes = trackWrites();

    await renderApp(backlog);
    const up = await button("Move PLAT-20 up");
    const issue = storedIssue("PLAT-20");

    issue.version += 1;
    await user.click(up);

    await expect(screen.findByRole("alert")).resolves.toHaveTextContent(
      "PLAT-20 changed before your move",
    );
    expect(rowKeys()[0]).toBe("PLAT-6");
    expect(writes).toStrictEqual(["/api/v1/issues/PLAT-20"]);
    await user.click(up);
    await waitFor(() => {
      expect(rowKeys()[0]).toBe("PLAT-20");
    });
    expect(issue.version).toBe(3);
  });

  it.each([backlog, "/issues/PLAT-20"])(
    "leaves %s read-only for a viewer",
    async (path) => {
      await renderApp(path, { persona: "viewer" });
      await screen.findByRole("link", { name: /PLAT-21/u });
      expect(
        screen.queryByRole("button", { name: /^Move PLAT-/u }),
      ).not.toBeInTheDocument();
    },
  );

  it("keeps priority-sorted views read-only for ordering", async () => {
    await renderApp("/issues?project=PLAT");
    await screen.findByRole("link", { name: /PLAT-21/u });
    expect(
      screen.queryByRole("button", { name: /^Move PLAT-/u }),
    ).not.toBeInTheDocument();
  });
});

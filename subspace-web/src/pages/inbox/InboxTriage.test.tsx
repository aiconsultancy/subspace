import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { notificationSeeds } from "@/mocks/fixtures/notifications.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const mention = "You were mentioned in PLAT-31";
const reply = "New reply on D-00042-PLAT";
const endpoint = "*/api/v1/notifications";

function button(name: string | RegExp) {
  return within(screen.getByRole("main")).getByRole("button", { name });
}

function checkbox(title: string) {
  return screen.getByRole("checkbox", { name: `Select ${title}` });
}

// A server policy change can classify an agent comment as important.
// The filtered total can also be newer than the broader breakdown.
function serverCounts({ request }: { readonly request: Request }) {
  const params = new URL(request.url).searchParams;

  if (params.get("important") !== "true") return;

  if (params.has("from")) return HttpResponse.json({ total: 0, groups: [] });

  return HttpResponse.json({
    total: 1,
    groups: [{ from: "agents", type: "issueCommentAdded", count: 1 }],
  });
}

describe("Inbox triage", () => {
  it("uses the server's Important groups and the current filter total for mark matching", async () => {
    server.use(http.get(`${endpoint}/unread-counts`, serverCounts));
    await renderApp("/inbox?important=true&from=agents", {
      persona: "contributor",
    });
    await screen.findByRole("button", { name: /^Agents\s*1$/u });
    await screen.findByRole("button", { name: /^Unread\s*0$/u });
    expect(
      screen.getByRole("button", { name: "Mark matching as read (0)" }),
    ).toHaveAttribute("aria-disabled", "true");
  });

  it("uses only the failed subset on retry and supports marking selected unread", async () => {
    const calls: string[] = [];
    server.use(
      http.post(`${endpoint}/:id/read`, ({ params }) => {
        calls.push(String(params["id"]));
      }),
      http.post(
        `${endpoint}/${notificationSeeds[0].id}/read`,
        () => HttpResponse.json({}, { status: 503 }),
        { once: true },
      ),
    );

    const { container } = await renderApp("/inbox?view=all", {
      persona: "contributor",
    });

    const user = userEvent.setup();
    await screen.findByRole("link", { name: mention });
    await user.click(checkbox(mention));
    await user.click(checkbox(reply));
    await user.click(button("Mark selected read"));
    const retry = await screen.findByRole("button", { name: "Retry failed" });
    expect(checkbox(mention)).toBeChecked();
    expect(checkbox(reply)).not.toBeChecked();
    await expect(axe(container)).resolves.toHaveNoViolations();
    await user.click(retry);
    await screen.findByRole("button", { name: `Mark unread: ${mention}` });
    expect(calls.filter((id) => id === notificationSeeds[0].id)).toHaveLength(
      2,
    );
    expect(calls.filter((id) => id === notificationSeeds[1].id)).toHaveLength(
      1,
    );
    await user.click(checkbox(mention));
    await user.click(button("Mark selected unread"));
    await screen.findByRole("button", { name: `Mark read: ${mention}` });
  });

  it("distinguishes loaded from all matching and forgets selections on access and filter changes", async () => {
    const latest = "New comment on WEB-3";
    const items = notificationSeeds.filter(({ title }) => title === latest);

    server.use(
      http.get(endpoint, () => HttpResponse.json({ items, nextCursor: "1" }), {
        once: true,
      }),
    );
    const { services } = await renderApp("/inbox", { persona: "contributor" });
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("button", { name: "Select loaded" }),
    );
    expect(checkbox(latest)).toBeChecked();
    await user.click(button("Select all matching"));
    await screen.findByRole("link", { name: reply });
    expect(checkbox(reply)).toBeChecked();
    expect(checkbox(latest)).toBeChecked();
    act(() => {
      services.accessResets.run();
    });
    await screen.findByRole("link", { name: reply });
    expect(checkbox(reply)).not.toBeChecked();
    await user.click(checkbox(reply));
    await user.click(button(/^People/u));
    await screen.findByRole("link", { name: reply });
    expect(checkbox(reply)).not.toBeChecked();
  });

  it("counts unread groups and lets the URL override the remembered Important setting", async () => {
    const search = {
      view: undefined,
      types: undefined,
      from: undefined,
      important: undefined,
    };

    const { router } = await renderApp("/inbox", { persona: "contributor" });
    const user = userEvent.setup();
    await screen.findByRole("button", { name: /^Agents\s*5$/u });
    await user.click(button(/^Important\s*7$/u));
    await screen.findByRole("button", { name: /^Agents\s*1$/u });
    await act(async () =>
      router.navigate({
        to: "/inbox",
        search: { ...search, important: false },
      }),
    );
    await screen.findByRole("button", { name: /^Agents\s*5$/u });
    await user.click(button(/^Agents\s*5$/u));
    await screen.findByRole("link", { name: "Progress on PLAT-31" });
    expect(router.state.location.search).toMatchObject({ important: false });
    await act(async () => router.navigate({ to: "/inbox", search }));
    await screen.findByRole("button", {
      name: /^Important\s*7$/u,
      pressed: true,
    });
  });
});

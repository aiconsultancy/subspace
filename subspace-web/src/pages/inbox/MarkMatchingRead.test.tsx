import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { notificationKeys } from "@/integrations/notifications/keys.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { NotificationFilters } from "@/integrations/notifications/types.ts";

const endpoint = "*/api/v1/notifications";

function trackWrites(total: number | null) {
  const calls: unknown[] = [];
  server.use(
    http.get(`${endpoint}/unread-counts`, ({ request }) => {
      if (!new URL(request.url).searchParams.has("from")) return;

      if (total === null) return HttpResponse.json({}, { status: 503 });

      return HttpResponse.json({ total, groups: [] });
    }),
    http.post(`${endpoint}/read-all`, async ({ request }) => {
      calls.push(await request.json());

      return HttpResponse.json({ count: total });
    }),
  );

  return calls;
}

const filters: NotificationFilters = {
  from: "people",
  types: ["mentioned"],
  important: true,
};

const filtered = "/inbox?view=all&from=people&types=mentioned&important=true";

describe("Mark matching notifications read", () => {
  it("writes immediately at 50 unread notifications", async () => {
    const calls = trackWrites(50);
    const user = userEvent.setup();
    await renderApp(filtered);
    await user.click(
      await screen.findByRole("button", { name: "Mark matching as read (50)" }),
    );
    await waitFor(() => {
      expect(calls).toStrictEqual([filters]);
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("at 51 allows cancellation and only writes the current filters on confirmation", async () => {
    const calls = trackWrites(51);
    const user = userEvent.setup();
    await renderApp(filtered);

    const trigger = await screen.findByRole("button", {
      name: "Mark matching as read (51)",
    });

    await user.click(trigger);
    await screen.findByRole("alertdialog", {
      name: "Mark 51 notifications as read?",
    });
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(trigger).toHaveFocus();
    });
    expect(calls).toStrictEqual([]);
    await user.click(trigger);
    await user.click(screen.getByRole("button", { name: "Mark as read" }));
    await waitFor(() => {
      expect(calls).toStrictEqual([filters]);
    });
    await waitFor(() => {
      expect(trigger).toHaveFocus();
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("dismisses a pending confirmation when the filters change at the same count", async () => {
    const calls = trackWrites(51);
    const user = userEvent.setup();
    const { router } = await renderApp(filtered);

    await user.click(
      await screen.findByRole("button", { name: "Mark matching as read (51)" }),
    );
    await screen.findByRole("alertdialog");

    await act(async () =>
      router.navigate({
        to: "/inbox",
        search: {
          from: "agents",
          view: undefined,
          types: undefined,
          important: undefined,
        },
      }),
    );
    await screen.findByRole("button", { name: "Mark matching as read (51)" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(calls).toStrictEqual([]);
  });

  it("keeps the trigger and discards consent when the count changes and returns", async () => {
    const calls = trackWrites(51);
    const user = userEvent.setup();
    const { services } = await renderApp(filtered);

    const trigger = await screen.findByRole("button", {
      name: "Mark matching as read (51)",
    });

    await user.click(trigger);
    await screen.findByRole("alertdialog");

    for (const total of [52, 51]) {
      await act(async () => {
        services.queryClient.setQueryData(notificationKeys.counts(filters), {
          total,
          groups: [],
        });
      });
      await expect(
        screen.findByRole("button", {
          name: `Mark matching as read (${total})`,
        }),
      ).resolves.toBe(trigger);
      await waitFor(() => {
        expect(trigger).toHaveFocus();
      });
      expect(screen.queryByRole("alertdialog")).toBeNull();
    }

    expect(calls).toStrictEqual([]);
  });

  it("keeps the previous count and asks before using a stale low total", async () => {
    const calls = trackWrites(12);
    const user = userEvent.setup();
    const { services } = await renderApp(filtered);

    const trigger = await screen.findByRole("button", {
      name: "Mark matching as read (12)",
    });

    server.use(
      http.get(`${endpoint}/unread-counts`, () =>
        HttpResponse.json({}, { status: 503 }),
      ),
    );
    await act(async () =>
      services.queryClient.invalidateQueries({
        queryKey: notificationKeys.counts(filters),
      }),
    );
    await user.click(trigger);
    await screen.findByRole("alertdialog", {
      name: "Mark notifications as read?",
    });
    expect(screen.getByText(/The last count was 12/u)).toBeVisible();
    expect(calls).toStrictEqual([]);
    await user.click(screen.getByRole("button", { name: "Mark as read" }));
    await waitFor(() => {
      expect(calls).toStrictEqual([filters]);
    });
  });

  it("never substitutes the whole inbox total for an unknown filtered count", async () => {
    const calls = trackWrites(null);
    const user = userEvent.setup();
    await renderApp(filtered, { persona: "contributor" });
    await screen.findByRole("link", { name: /^Inbox\s*10\s*unread$/u });

    const mark = await screen.findByRole("button", {
      name: "Mark matching as read",
    });

    expect(mark).toBeDisabled();
    await user.click(mark);
    expect(calls).toStrictEqual([]);
  });
});

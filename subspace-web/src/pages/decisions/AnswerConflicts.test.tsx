import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { fetchDecision, updateDecision } from "@/integrations/decisions/api.ts";
import { decisionKeys } from "@/integrations/decisions/keys.ts";
import { findReadable, saveRecord } from "@/mocks/handlers/decisions-store.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { DecisionDetail } from "@/integrations/decisions/types.ts";

async function opened(path: string) {
  const rendered = await renderApp(path);

  await screen.findByRole("heading", { level: 2 });

  return { user: userEvent.setup(), ...rendered };
}

/** The decision at its next version, without one of its options. */
function withoutOption(decision: DecisionDetail, optionId: string) {
  const options = decision.choices?.options ?? [];

  return {
    ...decision,
    version: decision.version + 1,
    choices: {
      ...decision.choices,
      options: options.filter((option) => option.id !== optionId),
    },
  };
}

/** The mock's stored approval, now under a newer reviewer rule (all must approve). */
function withNewRule(reference: string) {
  const record = findReadable(reference);

  if (!record?.approvalProgress) throw new Error(`No rule on ${reference}`);

  return {
    ...record,
    approvalProgress: {
      ...record.approvalProgress,
      mode: "all" as const,
      ruleVersion: "00000000-0000-4000-8000-000000004901",
    },
  };
}

/** The mock's stored approval with no reviewer rule, as before one was set. */
function withoutRule(reference: string) {
  const record = findReadable(reference);

  if (!record) throw new Error(`No decision ${reference}`);

  return { ...record, approvalProgress: null };
}

function answerSection() {
  return screen.getByRole("region", { name: "Your answer" });
}

describe("an answer while the proposal changes", () => {
  it("votes under the reviewer rule the person saw", async () => {
    const { user } = await opened("/decisions/D-00041-PLAT");

    // A reviewer's sign-off takes no comment.
    expect(
      screen.getByRole("radio", { name: /Sign off revision 5/u }),
    ).toBeChecked();
    expect(within(answerSection()).queryByRole("textbox")).toBeNull();

    // The project's reviewer rule changes; the decision itself does not.
    saveRecord(withNewRule("D-00041-PLAT"));
    await user.click(screen.getByRole("button", { name: "Answer" }));

    await expect(
      within(answerSection()).findByText(
        "This decision changed while you were answering. Check it, then answer again.",
      ),
    ).resolves.toBeVisible();

    await user.click(screen.getByRole("button", { name: "Answer" }));
    await expect(
      screen.findByRole("heading", {
        name: "You signed off PLAT-DOC-4 revision 5",
      }),
    ).resolves.toBeVisible();
  });

  it("sends no comment typed before a reviewer rule came in, and says so", async () => {
    const ruled = withNewRule("D-00041-PLAT");

    saveRecord(withoutRule("D-00041-PLAT"));

    const { user, services } = await opened("/decisions/D-00041-PLAT");

    await user.type(
      within(answerSection()).getByRole("textbox"),
      "Looks good to me.",
    );

    // A reviewer rule comes in and the page reads the decision again.
    saveRecord(ruled);
    await services.queryClient.refetchQueries({
      queryKey: decisionKeys.detail("D-00041-PLAT"),
    });
    await waitFor(() => {
      expect(within(answerSection()).queryByRole("textbox")).toBeNull();
    });

    await user.click(screen.getByRole("button", { name: "Answer" }));

    await expect(
      within(answerSection()).findByRole("alert"),
    ).resolves.toHaveTextContent(
      "Comments aren’t taken for sign-offs under this rule, so your comment wasn’t sent.",
    );

    await user.click(screen.getByRole("button", { name: "Answer" }));
    await expect(
      screen.findByRole("heading", {
        name: "You signed off PLAT-DOC-4 revision 5",
      }),
    ).resolves.toBeVisible();
  });

  it("answers against the version the person started from", async () => {
    const { user, services } = await opened("/decisions/D-00042-PLAT");

    await user.click(
      screen.getByRole("radio", { name: /Rotate on demand only/u }),
    );

    // Someone edits the proposal and the page reads it again meanwhile.
    const current = await fetchDecision(services.api, "D-00042-PLAT");

    await updateDecision(services.api, "D-00042-PLAT", {
      version: current.version,
      assigneeId: null,
    });
    await services.queryClient.refetchQueries({
      queryKey: decisionKeys.detail("D-00042-PLAT"),
    });
    await user.click(screen.getByRole("button", { name: "Answer" }));

    await expect(
      within(answerSection()).findByText(
        "This decision changed while you were answering. Check it, then answer again.",
      ),
    ).resolves.toBeVisible();
    expect(
      screen.getByRole("radio", { name: /Rotate on demand only/u }),
    ).toBeChecked();
  });

  it("says when the chosen option has gone", async () => {
    const { user, services } = await opened("/decisions/D-00042-PLAT");
    const current = await fetchDecision(services.api, "D-00042-PLAT");

    await user.click(
      screen.getByRole("radio", { name: /Rotate on demand only/u }),
    );
    server.use(
      http.get("*/api/v1/decisions/D-00042-PLAT", () =>
        HttpResponse.json(withoutOption(current, "on-demand")),
      ),
    );
    await services.queryClient.refetchQueries({
      queryKey: decisionKeys.detail("D-00042-PLAT"),
    });

    await expect(
      within(answerSection()).findByText(
        "“Rotate on demand only” is no longer offered. Choose another option.",
      ),
    ).resolves.toBeVisible();
    expect(
      screen.getByRole("radio", { name: /Expire after 30 days/u }),
    ).not.toBeChecked();
  });
});

import { screen, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { findReadable, saveRecord } from "@/mocks/handlers/decisions-store.ts";
import { renderApp } from "@/test/render.tsx";

const reference = "D-00035-PLAT";
const path = `/decisions/${reference}`;

function fixture() {
  const record = findReadable(reference);
  const change = record?.answerChanges?.[0];

  if (!record || !change) throw new Error("Missing answer change fixture");

  return { record, change };
}

describe("decision outcomes", () => {
  it("shows a custom answer without a selected option and credits the new author", async () => {
    const { container } = await renderApp(path, { persona: "viewer" });
    const outcome = await screen.findByRole("region", { name: "Outcome" });
    expect(outcome).toHaveTextContent("by Ada Kim");
    expect(outcome).toHaveTextContent(
      "Use cursors for live lists and offsets for frozen exports.",
    );
    expect(outcome).toHaveTextContent(
      "Keep the existing export links working.",
    );
    expect(outcome).not.toHaveTextContent("Opaque cursors");
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("omits the byline if there is no answer stamp or revision", async () => {
    const { record } = fixture();
    saveRecord({
      ...record,
      answeredById: null,
      answeredAt: null,
      answerChanges: [],
      revisions: [],
    });
    await renderApp(path);

    const outcome = await screen.findByRole("region", { name: "Outcome" });
    await expect(
      screen.findByText("No revisions recorded."),
    ).resolves.toBeVisible();
    expect(outcome).not.toHaveTextContent(/by |undefined/u);
    expect(within(outcome).queryByRole("time")).toBeNull();
  });

  it("does not credit a revision author when the answerer ID differs", async () => {
    const { record } = fixture();
    saveRecord({
      ...record,
      answeredById: "00000000-0000-4000-8000-000000005099",
    });
    await renderApp(path);

    const outcome = await screen.findByRole("region", { name: "Outcome" });
    await expect(
      screen.findByText("Changed answer and notes"),
    ).resolves.toBeVisible();
    expect(outcome).not.toHaveTextContent(/by |undefined/u);
  });

  it("shows who changed the answer, when and why, separately from revisions", async () => {
    await renderApp(path);

    const changes = await screen.findByRole("region", {
      name: "Answer changes",
    });

    const history = screen.getByRole("region", { name: "History" });

    await expect(
      within(history).findByText("Changed answer and notes"),
    ).resolves.toBeVisible();
    expect(history).not.toHaveTextContent("Opaque cursors");
    expect(changes).toHaveTextContent("Ada Kim");
    expect(changes).toHaveTextContent("19 Nov 2026 at 10:15");
    expect(changes).toHaveTextContent(
      "Export readers need to jump to a specific page.",
    );
  });

  it("pairs each answer with its own comment", async () => {
    await renderApp(path);

    const changes = await screen.findByRole("region", {
      name: "Answer changes",
    });

    const [before, after] = within(changes).getAllByRole("definition");
    expect(before).toHaveTextContent("Opaque cursors");
    expect(before).toHaveTextContent("Apply to all lists.");
    expect(after).toHaveTextContent(
      "Use cursors for live lists and offsets for frozen exports.",
    );
    expect(after).toHaveTextContent("Keep the existing export links working.");
  });

  it("keeps the previous answer in the latest change when reopened", async () => {
    const { record, change } = fixture();
    saveRecord({
      ...record,
      status: "proposed",
      customAnswer: null,
      answerNotes: null,
      answeredAt: null,
      answeredById: null,
      answerChanges: [
        {
          ...change,
          id: "00000000-0000-4000-8000-000000005036",
          changedAt: "2026-11-20T08:30:00Z",
          from: change.to,
          to: {
            status: "proposed",
            optionLabel: null,
            selectedOptionId: null,
            answerNotes: null,
          },
          reason: "Check with the export team.",
        },
        change,
      ],
    });
    await renderApp(path);

    const changes = await screen.findByRole("region", {
      name: "Answer changes",
    });

    const [latest, earlier] = within(changes).getAllByRole("listitem");
    expect(latest).toHaveTextContent("Use cursors for live lists");
    expect(latest).toHaveTextContent("Proposed");
    expect(earlier).toHaveTextContent("Opaque cursors");
    expect(screen.queryByRole("region", { name: "Outcome" })).toBeNull();
    expect(screen.getByRole("region", { name: "Your answer" })).toBeVisible();
  });

  it("uses only the values returned for each snapshot, even when a current option matches", async () => {
    const { record, change } = fixture();
    saveRecord({
      ...record,
      customAnswer: null,
      answerNotes: null,
      answerChanges: [
        {
          ...change,
          from: { ...change.from, optionLabel: null, answerNotes: null },
          to: { ...change.to, customAnswer: null, answerNotes: null },
        },
      ],
    });
    await renderApp(path);

    const changes = await screen.findByRole("region", {
      name: "Answer changes",
    });

    expect(changes).toHaveTextContent("Accepted");
    expect(changes).not.toHaveTextContent(
      /Opaque cursors|cursor|Custom answer|Comment|null|undefined/u,
    );
    expect(
      screen.getByRole("region", { name: "Outcome" }),
    ).not.toHaveTextContent(/Custom answer|Comment/u);
  });

  it("shows a superseded custom answer as plain text with no empty change panel", async () => {
    const { record } = fixture();
    const text = "<b>Preserve</b> [the links](https://example.test/)";
    saveRecord({
      ...record,
      status: "superseded",
      customAnswer: text,
      answerChanges: [],
    });
    await renderApp(path);
    const outcome = await screen.findByRole("region", { name: "Outcome" });
    expect(outcome).toHaveTextContent("Superseded");
    expect(outcome).toHaveTextContent(text);
    expect(within(outcome).queryByRole("link")).toBeNull();
    expect(screen.queryByRole("region", { name: "Answer changes" })).toBeNull();
  });
});

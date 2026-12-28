/** Helpers for tests of the comments on a document. */
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect } from "vitest";

import { comments } from "@/mocks/handlers/document-comments-store.ts";

import { briefPath } from "./linked-documents.ts";
import { renderLive } from "./live-transport.ts";
import { renderApp } from "./render.tsx";
import { selectWords } from "./select-words.ts";

import type { RenderAppOptions } from "./render.tsx";

export { answerDocument } from "./document-by-id.ts";

export { briefPath };

/** Comments on the Customer portal brief that the tests go by. */
export const said = {
  /** By Rui, on "most of those ask for something that we already know". */
  today: "Which of these can we answer",
  /** Joe's reply to it. */
  receipts: "Invoices and receipts. The guide for support says how.",
  /** By Lynx, on "The person who runs the team." */
  role: "Some teams share this between two people. Is it still one role?",
  /** By Perseus, and resolved. */
  sameDay: "On the same day as billing?",
  /** By Ada, on a passage of revision 1 that is gone. */
  measure: "Can we measure this?",
  /** By Rui, on the whole document. */
  welcome: "I send this page to everyone who joins the project.",
} as const;

/** Opens a document as Rui, by default the brief, once its comments show. */
export async function openComments(
  path = briefPath,
  options: RenderAppOptions = {},
) {
  const app = await renderLive(path, { persona: "contributor", ...options });

  await screen.findByRole("region", { name: "Comments" });
  await waitFor(() => {
    expect(app.services.queryClient.isFetching()).toBe(0);
  });

  return app;
}

/**
 * Opens the brief as Rui while its comments still load. It has no live
 * connection, which would read them a second time.
 */
export async function openLoading() {
  await renderApp(briefPath, { persona: "contributor" });
  await screen.findByRole("textbox", { name: "Add a comment" });
}

/** The text of the brief, with its marks. */
export const briefText = () =>
  screen.getByRole("article", { name: "Customer portal brief" });

/** The card of the thread that says `text`. */
export async function threadOf(text: string) {
  const comment = await screen.findByText(text, { exact: false });
  const card = comment.closest<HTMLElement>("[id^=thread-]");

  if (card === null) throw new Error("The comment is not in a thread.");

  return card;
}

/** Presses a button of the thread that says `text`: the last with that name. */
export async function press(text: string, name: string) {
  const buttons = within(await threadOf(text)).getAllByRole("button", { name });

  await userEvent.click(buttons.at(-1) ?? document.body);
}

/** Selects words of the brief and begins a comment on them. */
export async function commentOn(from: string, to = from) {
  selectWords(briefText(), from, to);
  await userEvent.click(
    screen.getByRole("button", { name: "Comment on the selected text" }),
  );
}

/** The comment that says `text`, as the mock API has it. */
export function commentSaying(text: string) {
  const comment = comments.find(({ body }) => body.includes(text));

  if (!comment) throw new Error("No comment says that.");

  return comment;
}

/** Changes a comment as someone else would: an open page has not heard of it. */
export function changeElsewhere(
  text: string,
  changes: Partial<ReturnType<typeof commentSaying>>,
) {
  const comment = commentSaying(text);

  Object.assign(comment, changes, { version: comment.version + 1 });
}

/** The box for a comment, a reply or an edit. */
export const box = (name = "Add a comment") =>
  screen.getByRole("textbox", { name });

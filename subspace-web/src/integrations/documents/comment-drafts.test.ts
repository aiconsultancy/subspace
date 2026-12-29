import { afterEach, describe, expect, it } from "vitest";

import { ApiError } from "@/lib/api/errors.ts";

import { createCommentDrafts } from "./comment-drafts.ts";

import type { DocumentComment } from "./comments.ts";

const key = "a comment";
const passage = { revisionNumber: 2, quote: "a limit", before: "", after: "" };

/** As much of a saved comment as the drafts look at. */
const saved = (version: number) => ({ version }) as DocumentComment;

function refusal(status: number, detail: string, currentVersion?: number) {
  return new ApiError({
    kind: currentVersion === undefined ? "refused" : "versionConflict",
    status,
    correlationId: null,
    problem: {
      type: "about:blank",
      title: "",
      status,
      detail,
      correlationId: null,
      errors: {},
      currentVersion: currentVersion ?? null,
    },
  });
}

/** Whether the browser would ask before it closes the tab. */
function asksOnUnload() {
  const event = new Event("beforeunload", { cancelable: true });

  globalThis.dispatchEvent(event);

  return event.defaultPrevented;
}

const drafts = createCommentDrafts();

describe("comment drafts", () => {
  afterEach(drafts.clear);

  it("keeps each text apart", () => {
    const reply = "a reply";
    const edit = "an edit";

    drafts.change(key, { text: "About all of it", passage });
    drafts.change(reply, { text: "A reply" });
    drafts.change(edit, { text: "An edit", original: "Before", version: 3 });

    expect(drafts.get(key)).toMatchObject({ text: "About all of it", passage });
    expect(drafts.get(reply)).toMatchObject({ text: "A reply", passage: null });
    expect(drafts.get(edit)).toMatchObject({ text: "An edit", version: 3 });

    drafts.close(reply);

    expect(drafts.get(reply)).toBeUndefined();
    expect(drafts.get(edit)).toBeDefined();
  });

  it("closes once it is sent, and sends it once", async () => {
    const answer = Promise.withResolvers<DocumentComment>();
    const sent: string[] = [];

    const deliver = async ({ text }: { readonly text: string }) => {
      sent.push(text);

      return answer.promise;
    };

    drafts.change(key, { text: "Hello" });

    const sending = drafts.send(key, deliver);

    expect(drafts.get(key)).toMatchObject({ sending: true });
    await drafts.send(key, deliver);
    answer.resolve(saved(1));
    await sending;

    expect(sent).toStrictEqual(["Hello"]);
    expect(drafts.get(key)).toBeUndefined();
  });

  it("keeps everything after a refusal, and says why", async () => {
    drafts.change(key, { text: "Hello", passage });
    await drafts.send(key, async () => {
      throw refusal(409, "Unarchive the document before editing.");
    });

    expect(drafts.get(key)).toMatchObject({
      text: "Hello",
      passage,
      sending: false,
      problem: "Unarchive the document before editing.",
    });
  });

  it("saves over a newer version only when asked again", async () => {
    const versions: number[] = [];

    drafts.change(key, { text: "Mine", original: "Before", version: 1 });
    await drafts.send(key, async () => {
      throw refusal(409, "The comment version is stale.", 5);
    });

    expect(drafts.get(key)).toMatchObject({
      text: "Mine",
      version: 5,
      problem: expect.stringMatching(/^Someone else changed this comment/u),
    });

    await drafts.send(key, async ({ version }) => {
      versions.push(version);

      return saved(6);
    });

    expect(versions).toStrictEqual([5]);
    expect(drafts.get(key)).toBeUndefined();
  });

  it("does not change while it is sent", async () => {
    const answer = Promise.withResolvers<DocumentComment>();

    drafts.change(key, { text: "Hello", passage });

    const sending = drafts.send(key, async () => answer.promise);

    drafts.change(key, { text: "Hello, and more", passage: null });
    expect(drafts.get(key)).toMatchObject({ text: "Hello", passage });
    answer.reject(refusal(403, "Not now."));
    await sending;
    drafts.change(key, { text: "Hello, and more" });

    expect(drafts.get(key)).toMatchObject({ text: "Hello, and more" });
  });

  it.each([
    [
      "refused",
      async () => {
        throw refusal(409, "Too late.");
      },
    ],
    ["saved", async () => saved(1)],
  ])(
    "leaves what the next person writes when one of the last session is %s late",
    async (_, answered: () => Promise<DocumentComment>) => {
      const { promise, resolve } = Promise.withResolvers<undefined>();

      drafts.change(key, { text: "Before signing out" });

      const sending = drafts.send(key, async () => {
        await promise;

        return answered();
      });

      drafts.clear();
      drafts.change(key, { text: "After signing in" });

      const mine = drafts.get(key);

      resolve(undefined);

      await expect(sending).resolves.toBeNull();
      expect(drafts.get(key)).toBe(mine);
    },
  );

  it("does not bring a draft back after the session ended", async () => {
    const answer = Promise.withResolvers<DocumentComment>();

    drafts.change(key, { text: "Hello" });

    const sending = drafts.send(key, async () => answer.promise);

    drafts.clear();
    answer.reject(refusal(409, "Too late."));
    await sending;

    expect(drafts.get(key)).toBeUndefined();
  });

  it("has the browser ask before unsaved text is lost", async () => {
    expect(asksOnUnload()).toBe(false);

    // An edit that changes nothing, and an empty form, are nothing to lose.
    drafts.change(key, { text: "Before", original: "Before", version: 1 });
    expect(asksOnUnload()).toBe(false);
    drafts.change(key, { text: "  " });
    expect(asksOnUnload()).toBe(false);

    drafts.change(key, { text: "After" });
    expect(asksOnUnload()).toBe(true);
    await drafts.send(key, async () => saved(2));
    expect(asksOnUnload()).toBe(false);
  });
});

import { github } from "./github.ts";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

import { Effect, Schema, Redacted } from "effect";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { signed, accountFor } from "../_subspace/client.ts";
import { CollectDeliveryEvidence, EvidenceError, Preview, fail, type Input } from "./contract.ts";

const capture = {
  web: "In subspace-web run mise run dev:mock. Capture the local mock with Playwright.",
  desktop: "In subspace-desktop run make capture OUT=dist/capture with fixture accounts.",
  ios: "In subspace-ios run make capture OUT=dist/capture with the iPhone and iPad fixtures.",
};
const bin = () =>
  process.env.SUBSPACE_EVIDENCE_BIN ||
  join(process.env.SUBSPACE_HOME || join(homedir(), ".subspace"), "bin");
const run = promisify(execFile);
type Image = { sha256: string; width: number; height: number; bytes: Buffer };
type Helper = {
  checkedImage: (name: string, bytes: Buffer) => Image;
  readRequest: (
    values: { issue: string; title: string; note: string; pr: string; commit: string },
    cards: Image[],
  ) => { fields: { title: string } };
  evidenceClient: (origin: string, token: () => Promise<string>) => unknown;
  planDelivery: (
    api: unknown,
    draft: unknown,
    user: string,
  ) => Promise<{
    id: string;
    previous: typeof Preview.fields.previous.Type;
    publish: () => Promise<string>;
  }>;
  ApiProblem: new (...args: never[]) => Error & { status: number };
  UncertainError: new (...args: never[]) => Error;
  CommandError: new (...args: never[]) => Error;
};
async function load(): Promise<Helper> {
  const helper = await import(pathToFileURL(join(bin(), "subspace_evidence.mjs")).href).catch(() =>
    fail("Set SUBSPACE_EVIDENCE_BIN to the trusted Subspace plugin bin directory."),
  );
  if (!helper.planDelivery || !helper.checkedImage)
    fail("Update the Subspace evidence helper to support guarded publication.");
  return helper;
}
async function prepare(clients: readonly (keyof typeof capture)[], signal: AbortSignal) {
  const tools = await Promise.allSettled([
    run(
      "node",
      [join(bin(), "subspace_evidence.mjs"), "doctor", ...clients.flatMap((c) => ["--capture", c])],
      { signal, timeout: 20000 },
    ),
    run("gh", ["--version"], { signal, timeout: 10000 }),
    load().then(() => ({ stdout: "Evidence helper supports guarded writes." })),
  ]);
  const messages = tools.map((tool, i) =>
    tool.status === "fulfilled"
      ? tool.value.stdout
      : tool.reason instanceof EvidenceError
        ? tool.reason.reason
        : tool.reason.stdout ||
          (i === 0 ? "Check Node 22+ and the evidence helper." : "Install GitHub CLI."),
  );
  return {
    status: tools.every((t) => t.status === "fulfilled")
      ? ("ready" as const)
      : ("missingTools" as const),
    message: [
      ...messages,
      ...clients.map((c) => capture[c]),
      "Use fixture data only. Inspect captures and Capn cards before committing.",
    ].join("\n"),
  };
}

async function evidence(
  request: Exclude<Input["request"], { mode: "prepare" }>,
  signal: AbortSignal,
  note: string,
  user: string,
  origin: string,
  token: () => Promise<string>,
) {
  const helper = await load();
  const api = helper.evidenceClient(origin, token);
  const git = github(request, signal);
  const urls = await git.verify();
  try {
    const images: Image[] = [];
    const cards = [];
    const seen = new Set<string>();
    for (const [index, path] of request.cards.entries()) {
      const image = helper.checkedImage(basename(path), await git.card(path));
      const { sha256, width, height } = image;
      if (seen.has(sha256)) fail("List each distinct card once.");
      seen.add(sha256);
      images.push(image);
      cards.push({ url: urls[index], sha256, width, height });
    }
    const draft = helper.readRequest(
      {
        issue: request.issue,
        title: request.title,
        note,
        pr: request.pullRequest,
        commit: request.head,
      },
      images,
    );
    const plan = await helper.planDelivery(api, draft, user);
    const preview = Schema.decodeUnknownSync(Preview)({
      actor: user,
      origin,
      issue: request.issue,
      pullRequest: request.pullRequest,
      head: request.head,
      title: draft.fields.title,
      note,
      cards,
      previous: plan.previous,
    });
    const digest = createHash("sha256")
      .update(JSON.stringify([origin, user, plan.id, preview]))
      .digest("hex");
    if (request.mode === "preview")
      return {
        status: "preview" as const,
        preview,
        digest,
        message:
          "Inspect the complete replacement, including any removed cards. Obtain explicit approval before publishing.",
      };
    if (digest !== request.approvedPreview)
      fail("Preview changed. Inspect it again before approving.");
    await git.verify();
    const message = await plan.publish();
    try {
      await git.verify();
    } catch {
      fail(
        "Evidence was written but the PR could not be reconfirmed. Check its head and preview again.",
      );
    }
    return { status: "published" as const, message };
  } catch (error) {
    if (error instanceof helper.ApiProblem)
      throw EvidenceError.make({
        // A card upload can succeed before another request is refused.
        // Only a publication without uploads is a single guarded write.
        refused: request.cards.length === 0 && error.status >= 400 && error.status < 500,
        reason: "Evidence request failed (HTTP " + error.status + "). Inspect the entry before retrying.",
      });
    if (error instanceof helper.UncertainError)
      fail("Write outcome unknown. Inspect the entry before previewing again.");
    if (error instanceof helper.CommandError) fail(error.message);
    throw error;
  }
}

const failure = (error: unknown) =>
  error instanceof EvidenceError
    ? error
    : EvidenceError.make({
        reason:
          "Could not verify the PR or tracker response. Check access and inspect the entry before retrying.",
      });
export const CollectDeliveryEvidenceLive = CollectDeliveryEvidence.live(
  Effect.succeed(
    Effect.fn(function* ({ request }, { secrets }) {
      if (request.mode === "prepare")
        return yield* Effect.tryPromise({
          try: (signal) => prepare(request.clients, signal),
          catch: failure,
        });
      const account = accountFor(secrets.SUBSPACE_TOKEN, bin());
      const me = yield* account.me;
      const note = yield* signed(me, request.checks, request.agent);
      const { base } = yield* account.connect;
      // Preserve a caller's pinned session when the helper asks for a fresh signature.
      const runWithAccount = Effect.runPromiseWith(yield* Effect.context());
      const token = async () => {
        const fresh = await runWithAccount(account.connect);
        if (base.origin !== fresh.base.origin) fail("Subspace origin changed. Preview again.");
        return Redacted.value(fresh.token);
      };
      return yield* Effect.tryPromise({
        try: (signal) => evidence(request, signal, note, me.userId, base.origin, token),
        catch: failure,
      });
    }),
  ),
);

import { github } from "./github.ts";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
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
async function prepare(clients: readonly (keyof typeof capture)[], signal: AbortSignal) {
  const tools = await Promise.allSettled([
    run(
      "node",
      [join(bin(), "subspace_evidence.mjs"), "doctor", ...clients.flatMap((c) => ["--capture", c])],
      { signal, timeout: 20000 },
    ),
    run("gh", ["--version"], { signal, timeout: 10000 }),
  ]);
  const messages = tools.map((tool, i) =>
    tool.status === "fulfilled"
      ? tool.value.stdout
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
  const helper = await import(pathToFileURL(join(bin(), "subspace_evidence.mjs")).href).catch(() =>
    fail("Set SUBSPACE_EVIDENCE_BIN to the trusted Subspace plugin bin directory."),
  );
  if (!helper.planDelivery)
    fail("Update the Subspace evidence helper to support guarded publication.");
  const api = helper.evidenceClient(origin, token);
  const git = github(request, signal);
  const urls = await git.verify();
  const dir = await mkdtemp(join(tmpdir(), "suco-evidence-"));
  try {
    const paths = [];
    for (const path of new Set(request.cards)) {
      const file = join(dir, basename(path));
      await writeFile(file, await git.card(path), { flag: "wx", mode: 0o600 });
      paths.push(file);
    }
    const draft = helper.readRequest({
      issue: request.issue,
      title: request.title,
      note,
      pr: request.pullRequest,
      commit: request.head,
      image: paths,
    });
    if (draft.images.length !== urls.length) fail("List each distinct card once.");
    const plan = await helper.planDelivery(api, draft);
    const preview = Schema.decodeUnknownSync(Preview)({
      issue: request.issue,
      pullRequest: request.pullRequest,
      head: request.head,
      title: draft.fields.title,
      note,
      cards: draft.images.map((image: object, i: number) => ({ ...image, url: urls[i] })),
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
      fail(
        "Evidence request refused (HTTP " +
          (error as { status: number }).status +
          "). Inspect the entry before retrying.",
      );
    if (error instanceof helper.UncertainError)
      fail("Write outcome unknown. Inspect the entry before previewing again.");
    if (error instanceof helper.CommandError)
      fail((error as Error).message.replaceAll(dir + "/", ""));
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const failure = (error: unknown) =>
  error instanceof EvidenceError
    ? error
    : EvidenceError.make({
        reason: "Check GitHub access and the tracker entry before previewing again.",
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
      const token = async () => {
        const fresh = await Effect.runPromise(account.connect);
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

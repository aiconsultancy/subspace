import { fail, github, type Input } from "./github.ts";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

import { Effect, Schema } from "effect";
import { tracker } from "./tracker.ts";
import { signed } from "../_subspace/client.ts";
import { CollectDeliveryEvidence, EvidenceError, Preview } from "./contract.ts";

const capture = {
  web: "In subspace-web run mise run dev:mock. Capture the local mock with Playwright.",
  desktop: "In subspace-desktop run make capture OUT=dist/capture with fixture accounts.",
  ios: "In subspace-ios run make capture OUT=dist/capture with the iPhone and iPad fixtures.",
};
async function evidence({ request }: Input, signal: AbortSignal) {
  const bin =
    process.env.SUBSPACE_EVIDENCE_BIN ||
    join(process.env.SUBSPACE_HOME || join(homedir(), ".subspace"), "bin");
  const helper = await import(pathToFileURL(join(bin, "subspace_evidence.mjs")).href).catch(() =>
    fail("Set SUBSPACE_EVIDENCE_BIN to the trusted Subspace plugin bin directory."),
  );
  if (request.mode === "prepare") {
    const clients = [...new Set(request.clients)];
    const report = await helper.main(["doctor", ...clients.flatMap((c) => ["--capture", c])]);
    return {
      status: report.code === 0 ? ("ready" as const) : ("missingTools" as const),
      message: [
        report.output,
        ...clients.map((c) => capture[c]),
        "Use fixture data only. Inspect captures and Capn cards before committing. Embed cards at the PR head.",
      ].join("\n"),
    };
  }
  const git = github(request, signal);
  const urls = await git.verify();
  const dir = await mkdtemp(join(tmpdir(), "suco-evidence-"));
  try {
    const call = tracker(bin, dir, request.issue, request.pullRequest, signal);
    const context = await call();
    if (!("me" in context)) return fail("Cannot inspect the evidence entry.");
    const note = await Effect.runPromise(signed(context.me, request.checks, request.agent));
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
    const preview = Schema.decodeUnknownSync(Preview)({
      issue: request.issue,
      pullRequest: request.pullRequest,
      head: request.head,
      title: draft.fields.title,
      note,
      cards: draft.images.map((image: object, i: number) => ({ ...image, url: urls[i] })),
      previous: context.previous,
    });
    const digest = createHash("sha256")
      .update(JSON.stringify([context.snapshot, preview]))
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
    const response = await call({
      expected: context.snapshot,
      fields: { title: preview.title, note, commit: request.head, image: paths },
      hashes: preview.cards.map((card) => card.sha256),
    });
    if (!("message" in response)) return fail("Could not confirm publication.");
    try {
      await git.verify();
    } catch {
      fail(
        "Evidence was written but the PR could not be reconfirmed. Check its head and preview again.",
      );
    }
    return { status: "published" as const, message: response.message };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export const CollectDeliveryEvidenceLive = CollectDeliveryEvidence.live(
  Effect.succeed((input) =>
    Effect.tryPromise({
      try: (signal) => evidence(input, signal),
      catch: (error) =>
        error instanceof EvidenceError
          ? error
          : EvidenceError.make({
              reason:
                "Could not confirm evidence. Check the installed helper, GitHub access, cards and tracker entry before previewing again.",
            }),
    }),
  ),
);

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { Schema } from "effect";
import { Me } from "../_subspace/client.ts";
import { fail } from "./github.ts";
import { Preview } from "./contract.ts";

// The paired Desktop signer requires Node. Keep credentials inside the helper process.
const bridge = `
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { createHash } from "node:crypto";
const input = JSON.parse(readFileSync(process.env.EVIDENCE_INPUT, "utf8"));
const load = (name) => import(pathToFileURL(join(input.bin, name)).href);
const auth = await load("subspace_token.mjs");
const helper = await load("subspace_evidence.mjs");
async function run() {
  const settings = await auth.loadSettings();
  const api = helper.apiClient(settings);
  const me = await auth.apiRequest(settings, "GET", "/me", {
    token: await auth.accessToken(settings),
  });
  const issue = await api.issue(input.issue);
  if (issue.identifier !== input.issue) return { error: "Use the current issue identifier." };
  const entries = await api.list(issue.id);
  const matches = entries.filter(
    (row) => row.pullRequestUrl?.toLowerCase() === input.pr.toLowerCase(),
  );
  if (matches.length > 1 || matches.some((row) => row.pullRequestUrl !== input.pr))
    return { error: "Resolve duplicate or noncanonical PR entries before publishing." };
  const previous = matches[0] ?? null;
  const snapshot = createHash("sha256")
    .update(
      JSON.stringify([
        settings.apiUrl,
        me.userId,
        issue.id,
        previous?.id,
        previous?.version,
        previous?.mediaRevision,
      ]),
    )
    .digest("hex");
  if (!input.publish) return { me, snapshot, previous };
  const { expected, fields, hashes } = input.publish;
  const draft = helper.readRequest({ ...fields, issue: issue.id, pr: input.pr });
  if (
    snapshot !== expected ||
    JSON.stringify(draft.images.map((i) => i.sha256)) !== JSON.stringify(hashes)
  )
    return { error: "Preview changed. Inspect it again before approving." };
  const message = await helper.add(
    { ...api, issue: async () => issue, list: async () => entries },
    draft,
  );
  return { message };
}
try {
  console.log(JSON.stringify(await run()));
} catch (error) {
  if (!Number.isInteger(error.status)) throw error;
  console.log(
    JSON.stringify({
      error:
        "Evidence request refused (HTTP " + error.status + "). Inspect the entry before retrying.",
    }),
  );
}
`;
const Reply = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ error: Schema.String }),
    Schema.Struct({ me: Me, snapshot: Schema.NonEmptyString, previous: Preview.fields.previous }),
    Schema.Struct({ message: Schema.String }),
  ]),
);
export function tracker(bin: string, dir: string, issue: string, pr: string, signal: AbortSignal) {
  return async (publish?: {
    expected: string;
    fields: { title: string; note: string; commit: string; image: string[] };
    hashes: string[];
  }) => {
    const file = join(dir, publish ? "publish.json" : "inspect.json");
    await writeFile(file, JSON.stringify({ bin, issue, pr, publish }), { flag: "wx", mode: 0o600 });
    const { stdout } = await promisify(execFile)(
      "node",
      ["--input-type=module", "--eval", bridge],
      { env: { ...process.env, EVIDENCE_INPUT: file }, timeout: 120000, signal },
    );
    const result = Schema.decodeUnknownSync(Reply)(stdout);
    if ("error" in result) return fail(result.error);
    return result;
  };
}

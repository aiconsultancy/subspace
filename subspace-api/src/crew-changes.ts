import { Effect, Schema } from "effect";
import { HttpApiEndpoint } from "effect/http-api";
import { endpointErrors, problem } from "./problems";
import { Uuid } from "./validation";

// Only opaque single-segment registration IDs go into the gateway path.
// File names, project selectors and snapshot cursors are always query values.
const registration = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/u));
const shipParams = { fleetId: Uuid, captain: registration };
const memberParams = { ...shipParams, member: registration };
const mode = Schema.Literals(["branch", "committed", "working"]);
const project = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_-]{0,47}$/u));
const cursor = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,512}$/u));
const fingerprint = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/u));
const query = { project: Schema.optional(project), mode, page: Schema.optional(cursor) };
const path = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
const text = Schema.NullOr(Schema.String);
const checkout = Schema.Struct({
  member: registration,
  name: Schema.String,
  project: Schema.NullOr(project),
  branch: text,
  head: text,
  changedFiles: Schema.NullOr(Schema.Int),
});
const file = Schema.Struct({
  path,
  previousPath: text,
  status: Schema.Literals(["added", "removed", "modified", "renamed"]),
  additions: Schema.NullOr(Schema.Int),
  deletions: Schema.NullOr(Schema.Int),
  untracked: Schema.optional(Schema.Boolean),
  binary: Schema.optional(Schema.Boolean),
  kind: Schema.optional(Schema.Literals(["submodule", "symlink"])),
  patch: text,
  patchNextPage: Schema.optional(cursor),
});
const summary = Schema.Struct({
  ship: registration,
  member: registration,
  project: Schema.NullOr(project),
  mode,
  fingerprint,
  unstable: Schema.Boolean,
  branch: text,
  head: text,
  base: Schema.NullOr(Schema.Struct({ ref: Schema.String, commit: Schema.String })),
  total: Schema.Int,
  additions: Schema.Int,
  deletions: Schema.Int,
  files: Schema.Array(file),
  nextPage: Schema.optional(cursor),
});
const patch = Schema.Struct({ fingerprint, file });
const root = "/fleets/:fleetId/ships/:captain";
const diff = `${root}/crew/:member/diff`;
export const crewCheckouts = HttpApiEndpoint.get("crewCheckouts", `${root}/checkouts`, {
  params: shipParams,
  error: endpointErrors,
  success: Schema.Struct({ items: Schema.Array(checkout), partial: Schema.Boolean }),
});
export const crewDiff = HttpApiEndpoint.get("crewDiff", diff, {
  params: memberParams,
  query,
  success: summary,
  error: endpointErrors,
});
export const crewPatch = HttpApiEndpoint.get("crewPatch", `${diff}/file`, {
  params: memberParams,
  query: { ...query, path, at: fingerprint },
  success: patch,
  error: endpointErrors,
});

const fleet = Schema.Struct({
  gateway: Schema.Struct({
    features: Schema.Array(Schema.Struct({ key: Schema.String, enabled: Schema.Boolean })),
  }),
});
const ship = Schema.Struct({
  id: registration,
  available: Schema.Boolean,
  detailStale: Schema.optional(Schema.Boolean),
  crew: Schema.optional(Schema.NullOr(Schema.Struct({ partial: Schema.optional(Schema.Boolean) }))),
  crewMembers: Schema.Array(
    Schema.Struct({
      id: registration,
      name: Schema.String,
      contexts: Schema.Array(
        Schema.Struct({
          project: Schema.NullOr(project),
          git: Schema.NullOr(
            Schema.Struct({
              branch: text,
              head: text,
              changedFiles: Schema.NullOr(Schema.Int),
              error: Schema.optional(Schema.String),
            }),
          ),
        }),
      ),
    }),
  ),
});

type Access = { origin: string; session: string };
const unavailable = () => problem(503, "Crew changes are unavailable. Try again.");
const changed = () => problem(409, "This checkout has changed. Refresh the diff.");

async function boundedBody(response: Response) {
  // Limit a single decoded response, including when the gateway streams it.
  if (!response.body) throw new Error("Missing response");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) throw new Error("Response too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

function read<A>(
  access: Access,
  route: string,
  schema: Schema.Decoder<A>,
  values: Readonly<Record<string, string | undefined>> = {},
) {
  const url = new URL("/api/v1/" + route, access.origin);
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return Effect.gen(function* () {
    const signal = AbortSignal.timeout(15000);
    const response = yield* Effect.tryPromise({
      try: (cancel) =>
        fetch(url, {
          headers: { Authorization: "Bearer " + access.session },
          redirect: "error",
          signal: AbortSignal.any([signal, cancel]),
        }),
      catch: unavailable,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      if (response.status === 409) return yield* Effect.fail(changed());
      if (response.status === 404)
        return yield* Effect.fail(problem(404, "Crew changes are unavailable for this checkout."));
      if (response.status === 401 || response.status === 403)
        return yield* Effect.fail(problem(403, "Fleet access is required to view these changes."));
      return yield* Effect.fail(unavailable());
    }
    return yield* Effect.tryPromise({
      try: async () => Schema.decodeUnknownSync(schema)(await boundedBody(response)),
      catch: unavailable,
    });
  });
}

export function checkouts(access: Access, captain: string) {
  return Effect.gen(function* () {
    const { gateway } = yield* read(access, "fleet", fleet);
    if (!gateway.features.some((feature) => feature.key === "api.crewDiffs" && feature.enabled))
      return yield* Effect.fail(problem(404, "This fleet does not support crew changes."));
    const detail = yield* read(access, `ships/${captain}`, ship);
    if (!detail.available || detail.detailStale || detail.id !== captain)
      return yield* Effect.fail(unavailable());
    const items = detail.crewMembers.flatMap(({ id, name, contexts }) =>
      contexts.flatMap(({ project, git }) =>
        !git || git.error !== undefined
          ? []
          : [
              {
                member: id,
                name,
                project,
                branch: git.branch,
                head: git.head,
                changedFiles: git.changedFiles,
              },
            ],
      ),
    );
    return { items, partial: detail.crew?.partial ?? false };
  });
}

type Target = { captain: string; member: string };
type Options = { project?: string | undefined; mode: string; page?: string | undefined };
const route = ({ captain, member }: Target) => `ships/${captain}/crew/${member}/diff`;
export function changes(access: Access, target: Target, options: Options) {
  return Effect.gen(function* () {
    const result = yield* read(access, route(target), summary, options);
    if (
      result.ship !== target.captain ||
      result.member !== target.member ||
      result.project !== (options.project ?? null) ||
      result.mode !== options.mode
    )
      return yield* Effect.fail(unavailable());
    if (result.unstable) return yield* Effect.fail(changed());
    return result;
  });
}

export function filePatch(
  access: Access,
  target: Target,
  options: Options & { path: string; at: string },
) {
  return Effect.gen(function* () {
    const result = yield* read(access, route(target) + "/file", patch, options);
    if (result.fingerprint !== options.at || result.file.path !== options.path)
      return yield* Effect.fail(changed());
    return result;
  });
}

import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Effect, Option, Redacted, Schema } from "effect";
import {
  SubspaceAgentRequired,
  SubspaceNotConnected,
  SubspaceRefused,
  SubspaceUnavailable,
} from "./errors.ts";

// The installed helper owns sign-in. A paired device needs a fresh token per request.
// An argv path makes the helper run its own CLI when imported.
const signIn = `
  import { pathToFileURL } from "node:url";
  const helper = await import(pathToFileURL(process.env.SUCO_SUBSPACE_HELPER).href);
  try {
    const settings = await helper.loadSettings();
    const token = await helper.accessToken(settings);
    // Both requests are authenticated by the API. Compare the device key ID
    // of two fresh device signatures so a changed profile cannot switch the writer.
    let device = null;
    if (settings.provider === "pairing") {
      const header = JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString());
      if (header.typ !== "subspace-device+jwt" || !header.kid) throw new Error("Missing device identity.");
      device = header.kid;
    }
    console.log(JSON.stringify({ origin: settings.apiUrl, token, device }));
  } catch (error) {
    if (!(error instanceof helper.TokenError)) throw error;
    console.log(JSON.stringify({ reason: error.message }));
  }
`;
const signedIn = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      origin: Schema.String,
      device: Schema.NullOr(Schema.NonEmptyString),
      token: Schema.RedactedFromValue(Schema.NonEmptyString),
    }),
    Schema.Struct({ reason: Schema.String }),
  ]),
);
const disconnected = () =>
  SubspaceNotConnected.make({
    reason: "Connect with the Subspace plugin or set SUBSPACE_TOKEN and SUBSPACE_API_URL.",
  });
const local = (bin?: string) =>
  Effect.tryPromise({
    try: (signal) => {
      const home = process.env.SUBSPACE_HOME || join(homedir(), ".subspace");
      return promisify(execFile)("node", ["--input-type=module", "--eval", signIn], {
        signal,
        timeout: 20_000,
        env: {
          ...process.env,
          SUCO_SUBSPACE_HELPER: join(bin ?? join(home, "bin"), "subspace_token.mjs"),
        },
      });
    },
    catch: (error) =>
      error instanceof Error && "killed" in error && error.killed
        ? SubspaceNotConnected.make({ reason: "Subspace sign-in timed out." })
        : disconnected(),
  }).pipe(
    Effect.flatMap(({ stdout }) =>
      Schema.decodeEffect(signedIn)(stdout).pipe(Effect.mapError(disconnected)),
    ),
    Effect.flatMap((result) =>
      "reason" in result ? SubspaceNotConnected.make(result) : Effect.succeed(result),
    ),
  );

const Me = Schema.Struct({
  userId: Schema.String,
  kind: Schema.Literals(["human", "agent"]),
  displayName: Schema.String,
});
type Me = typeof Me.Type;

const Project = Schema.Struct({ id: Schema.String });

/**
 * Say in a text who wrote it. Agents use the account of a person, and Subspace asks
 * them to always say so. An agent with an account of its own does not.
 */
export const signed = ({ kind, displayName }: Me, text: string, agent?: string) => {
  if (kind === "agent") return Effect.succeed(text);
  if (!agent)
    return Effect.fail(
      SubspaceAgentRequired.make({
        reason: "Supply your exact model and version in agent when writing for a person.",
      }),
    );
  return Effect.succeed(`**On behalf of ${displayName} (${agent}):**\n\n${text}`);
};

const problem = Schema.Struct({ detail: Schema.String });
type Query = Readonly<Record<string, string | boolean | readonly string[] | undefined>>;

export function apiPath(path: string, query: Query = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) params.append(key, String(item));
  }
  return "/api/v1" + path + (params.size ? "?" + params.toString() : "");
}

export function accountFor(
  token: Effect.Effect<Redacted.Redacted, { readonly _tag: "SecretMissing" }>,
  bin?: string,
) {
  const connect = Effect.gen(function* () {
    const connection = yield* Effect.option(token).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => local(bin),
          onSome: (value) =>
            Effect.succeed({
              origin: process.env.SUBSPACE_API_URL ?? "",
              token: value,
              device: null,
            }),
        }),
      ),
    );
    const base = URL.parse(connection.origin);
    const loopback = base && /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/u.test(base.hostname);
    if (!base || !(base.protocol === "https:" || (base.protocol === "http:" && loopback))) {
      return yield* SubspaceNotConnected.make({
        reason: "Set SUBSPACE_API_URL to an HTTPS or loopback address.",
      });
    }
    return { base, loopback, token: connection.token, device: connection.device };
  });
  type Connection = Effect.Success<typeof connect>;
  type Expected = { origin: string; actor: string };
  const request = Effect.fnUntraced(function* <A, I>(
    connection: Connection,
    method: "GET" | "POST" | "PATCH",
    path: string,
    answer: Schema.Codec<A, I>,
    query: Query = {},
    data?: Schema.JsonObject,
  ) {
    const { base, loopback } = connection;
    const url = new URL(apiPath(path, query), base.origin);
    const { status, body } = yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(url, {
          method,
          ...(data === undefined ? {} : { body: JSON.stringify(data) }),
          headers: {
            ...(data === undefined ? {} : { "Content-Type": "application/json" }),
            Authorization: "Bearer " + Redacted.value(connection.token),
          },
          proxy: loopback ? false : undefined,
          redirect: "error",
          signal,
        });
        return { status: response.status, body: await response.json().catch(() => null) };
      },
      catch: () => SubspaceUnavailable.make({ reason: "Cannot reach Subspace." }),
    }).pipe(
      Effect.timeout("15 seconds"),
      Effect.catchTag("TimeoutError", () =>
        SubspaceUnavailable.make({ reason: "Subspace did not respond in 15 seconds." }),
      ),
    );
    if (status >= 400) {
      const reason = Schema.is(problem)(body) ? body.detail : "HTTP " + status;
      return yield* status < 500
        ? SubspaceRefused.make({ status, reason })
        : SubspaceUnavailable.make({ reason });
    }
    return yield* Schema.decodeUnknownEffect(answer)(body).pipe(
      Effect.mapError(() =>
        SubspaceUnavailable.make({ reason: "Unexpected response from Subspace." }),
      ),
    );
  });
  const get = <A, I>(path: string, answer: Schema.Codec<A, I>, query?: Query) =>
    connect.pipe(Effect.flatMap((c) => request(c, "GET", path, answer, query)));
  const verifiedConnection = Effect.fnUntraced(function* (expected?: Expected) {
    const c = yield* connect;
    if (!expected) return c;
    const changed = () =>
      SubspaceNotConnected.make({ reason: "Account or origin changed. Preview again." });
    if (c.base.origin !== expected.origin) return yield* changed();
    const me = yield* request(c, "GET", "/me", Me);
    if (me.userId !== expected.actor) return yield* changed();
    if (!c.device) return c;
    const fresh = yield* connect;
    if (fresh.base.origin !== expected.origin || fresh.device !== c.device) return yield* changed();
    return fresh;
  });
  return {
    connect,
    get,
    pinnedGet: <A, I>(
      expected: Expected,
      path: string,
      answer: Schema.Codec<A, I>,
      query?: Query,
    ) =>
      verifiedConnection(expected).pipe(
        Effect.flatMap((c) => request(c, "GET", path, answer, query)),
      ),
    send: <A, I>(
      method: "POST" | "PATCH",
      path: string,
      data: Schema.JsonObject,
      answer: Schema.Codec<A, I>,
      expected?: Expected,
    ) =>
      verifiedConnection(expected).pipe(
        Effect.flatMap((c) => request(c, method, path, answer, {}, data)),
      ),
    me: get("/me", Me),
    identity: Effect.gen(function* () {
      const connection = yield* connect;
      const me = yield* request(connection, "GET", "/me", Me);
      return { actor: me.userId, origin: connection.base.origin };
    }),
    projectId: (project: string) =>
      get("/projects/" + encodeURIComponent(project), Project).pipe(Effect.map(({ id }) => id)),
  };
}

import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Effect, Option, Redacted, Schema } from "effect";
import { SubspaceNotConnected, SubspaceRefused, SubspaceUnavailable } from "./errors.ts";

// The installed helper owns sign-in. A paired device needs a fresh token per request.
// An argv path makes the helper run its own CLI when imported.
const signIn = `
  import { pathToFileURL } from "node:url";
  const helper = await import(pathToFileURL(process.env.SUCO_SUBSPACE_HELPER).href);
  const settings = await helper.loadSettings();
  const token = await helper.accessToken(settings);
  console.log(JSON.stringify({ origin: settings.apiUrl, token }));
`;
const signedIn = Schema.fromJsonString(
  Schema.Struct({
    origin: Schema.String,
    token: Schema.RedactedFromValue(Schema.NonEmptyString),
  }),
);
const disconnected = () =>
  SubspaceNotConnected.make({
    reason: "Connect with the Subspace plugin or set SUBSPACE_TOKEN and SUBSPACE_API_URL.",
  });
const local = Effect.tryPromise({
  try: (signal) => {
    const home = process.env.SUBSPACE_HOME || join(homedir(), ".subspace");
    return promisify(execFile)("node", ["--input-type=module", "--eval", signIn], {
      signal,
      timeout: 20_000,
      env: { ...process.env, SUCO_SUBSPACE_HELPER: join(home, "bin", "subspace_token.mjs") },
    });
  },
  catch: disconnected,
}).pipe(
  Effect.flatMap(({ stdout }) => Schema.decodeEffect(signedIn)(stdout)),
  Effect.mapError(disconnected),
);

const problem = Schema.Struct({ detail: Schema.String });
type Query = Readonly<Record<string, string | boolean | readonly string[] | undefined>>;

export function accountFor(
  token: Effect.Effect<Redacted.Redacted, { readonly _tag: "SecretMissing" }>,
) {
  const get = Effect.fnUntraced(function* <A, I>(
    path: string,
    answer: Schema.Codec<A, I>,
    query: Query = {},
  ) {
    const connection = yield* Effect.option(token).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => local,
          onSome: (value) =>
            Effect.succeed({
              origin: process.env.SUBSPACE_API_URL ?? "http://127.0.0.1:3000",
              token: value,
            }),
        }),
      ),
    );
    const base = URL.parse(connection.origin);
    if (
      !base ||
      !(
        base.protocol === "https:" ||
        (base.protocol === "http:" &&
          /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/u.test(base.hostname))
      )
    ) {
      return yield* SubspaceNotConnected.make({
        reason: "Use HTTPS or a loopback address for Subspace.",
      });
    }
    const url = new URL("/api/v1" + path, base.origin);
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined) continue;
      for (const item of Array.isArray(value) ? value : [value])
        url.searchParams.append(key, String(item));
    }
    const { status, body } = yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(url, {
          headers: { Authorization: "Bearer " + Redacted.value(connection.token) },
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
  return { get };
}

// The fleet build replaces the desktop account module entirely. Only GET exists here.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Effect, Schema } from "effect";
import { SubspaceUnavailable } from "./errors.ts";

const unavailable = () =>
  SubspaceUnavailable.make({ reason: "The signed officer request failed or returned invalid data." });

export const accountFor = () => ({
  get: <A, I>(
    path: string,
    answer: Schema.Codec<A, I>,
    query: Record<string, string | boolean | readonly string[] | undefined> = {},
  ) =>
    Effect.tryPromise({
      try: async (signal) => {
        if (!/^\/(issues|projects|decisions)(\/[^/?#]+(\/comments)?)?$/u.test(path))
          throw new Error("Unsupported read");
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries(query)) {
          if (value === undefined) continue;
          for (const item of Array.isArray(value) ? value : [value]) params.append(key, String(item));
        }
        const target = "/api/v1" + path + (params.size ? "?" + params : "");
        const { stdout } = await promisify(execFile)(
          "/opt/subspace-fleet/bin/subspace-request",
          ["--method", "GET", target],
          { signal, timeout: 15000, maxBuffer: 8 * 1024 * 1024 },
        );
        return JSON.parse(stdout);
      },
      catch: unavailable,
    }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(answer)),
      Effect.mapError(unavailable),
    ),
});

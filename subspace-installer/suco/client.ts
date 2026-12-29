// The fleet build replaces the desktop account module entirely. Only GET exists here.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Effect, Schema } from "effect";
import { SubspaceUnavailable } from "./errors.ts";

const run = promisify(execFile);
const command = process.env.SUBSPACE_REQUEST;
if (!command?.startsWith("/")) throw new Error("Missing signed officer command");

const unavailable = () =>
  SubspaceUnavailable.make({ reason: "The signed officer request failed or returned invalid data." });

type Query = Record<string, string | boolean | readonly string[] | undefined>;

export function apiPath(path: string, query: Query = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) params.append(key, String(item));
  }
  return "/api/v1" + path + (params.size ? "?" + params : "");
}

const routes = [
  /^\/documents\/[^/?#]+$/u,
  /^\/initiatives\/[^/?#]+(?:\/projects)?$/u,
  /^\/issue-cycles$/u,
  /^\/issues(?:\/[^/?#]+(?:\/relations|\/documents|\/attachments|\/activity|\/comments(?:\/[^/?#]+\/replies)?)?)?$/u,
  /^\/projects(?:\/[^/?#]+(?:\/(?:milestones|review-requirements))?)?$/u,
  /^\/decisions(?:\/[^/?#]+)?$/u,
  /^\/fleets\/[^/?#]+(?:\/channel-statuses)?$/u,
];

export const accountFor = () => ({
  get: <A, I>(
    path: string,
    answer: Schema.Codec<A, I>,
    query: Query = {},
  ) =>
    Effect.tryPromise({
      try: async (signal) => {
        if (!routes.some((route) => route.test(path)) ||
            path.split("/").some((part) => /^(?:\.{1,2})$|[/\\?#]/u.test(decodeURIComponent(part))))
          throw new Error("Unsupported read");
        const target = apiPath(path, query);
        const { stdout } = await run(
          command,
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

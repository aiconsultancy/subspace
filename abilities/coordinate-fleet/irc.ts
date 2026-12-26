import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Effect } from "effect";
import type { Proposal, Result } from "./contract.ts";

export const digestOf = (value: unknown) =>
  createHash("sha256")
    .update(
      JSON.stringify(value, (_key, v) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((key) => [key, v[key]]),
            )
          : v,
      ),
    )
    .digest("hex");

// Use only the paired helper. Never pass a token, a caller-selected server or
// text from a briefing to the command line.
export function irc(home = process.env.SUBSPACE_HOME || join(homedir(), ".subspace")) {
  const script = join(home, "bin", "subspace_irc.mjs");
  const run = async (args: string[], signal: AbortSignal) =>
    (
      await promisify(execFile)("node", [script, "--sign-in", "pairing", ...args], {
        signal,
        timeout: 30000,
        maxBuffer: 256 * 1024,
      })
    ).stdout;

  return (proposal: Proposal, origin: string, stillEligible: Effect.Effect<boolean>) =>
    Effect.tryPromise({
      try: async (signal): Promise<Result["notification"]> => {
        const { fleet, channel, message, agent, actor, issueId, assigneeId } = proposal;
        if (!channel || !message) return "refused";
        const route = ["--fleet", fleet];
        const history = () => run(["history", channel, ...route, "--limit", "100"], signal);
        const { stdout } = await promisify(execFile)(
          "node",
          [join(home, "bin", "subspace_token.mjs"), "--describe"],
          { signal, timeout: 15000 },
        );
        const settings = JSON.parse(stdout);
        if (
          settings.sign_in !== "pairing" ||
          !settings.hosted ||
          new URL(settings.api_url).origin !== origin
        )
          return "refused";
        const channels = await run(["channels"], signal);
        if (!channels.startsWith(`You are ${actor}, IRC account `)) return "refused";
        if (!channels.split("\n").some((line) => line.trim().split(/\s+/u)[0] === channel))
          return "refused";
        if ((await history()).includes(message)) return "observed";
        if (!(await Effect.runPromise(stillEligible, { signal }))) return "refused";
        // Reserve once before sending. Keep a tombstone even on interruption or
        // lost acknowledgement. History alone can truncate or be unavailable.
        const dir = join(home, "coordination");
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const key = digestOf([origin, issueId, fleet, assigneeId, channel]);
        try {
          await writeFile(join(dir, key), "reserved\n", { flag: "wx", mode: 0o600 });
        } catch {
          return "uncertain";
        }
        const body = message.slice(`[on behalf of ${actor} (${agent})] `.length);
        try {
          await run(["say", channel, ...route, "--as", agent, "--for", actor, "--", body], signal);
          return "done";
        } catch {
          const observed = await history().then(
            (lines) => lines.includes(message),
            () => false,
          );
          return observed ? "observed" : "uncertain";
        }
      },
      catch: () => "refused" as const,
    }).pipe(Effect.catch((state) => Effect.succeed(state)));
}

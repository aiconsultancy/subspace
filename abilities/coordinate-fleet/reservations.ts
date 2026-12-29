import { createHash } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";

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

export const home = () => process.env.SUBSPACE_HOME || join(homedir(), ".subspace");

// Exclusive creation works across MCP and CLI processes sharing this operator home.
// On interruption or an unresolved write the reservation remains for manual inspection.
export const reserve = (kind: "send" | "assignment", key: readonly unknown[]) =>
  Effect.tryPromise(async () => {
    const dir = join(home(), "coordination");
    const file = join(dir, kind + "-" + digestOf(key));
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(file, "reserved\n", { flag: "wx", mode: 0o600 });
    return Effect.tryPromise(() => unlink(file)).pipe(Effect.ignore);
  }).pipe(Effect.option);

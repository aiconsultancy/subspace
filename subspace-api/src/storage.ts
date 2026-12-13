import { constants, copyFileSync, linkSync } from "node:fs";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Context, Effect } from "effect";
import { required } from "./config";

type PutOutcome = "written" | "refused" | "unknown";

interface BlobStore {
  put: (key: string, bytes: Uint8Array, deadline?: Date) => Promise<PutOutcome>;
  get: (key: string, signal?: AbortSignal) => Promise<Uint8Array>;
  range: (key: string, offset: number, length: number) => Promise<Uint8Array>;
  delete: (key: string) => Promise<void>;
}

export class Storage extends Context.Service<Storage, BlobStore>()("subspace/Storage") {}

export const uploadObjectKey = (row: { organisationId: string; id: string }) =>
  `${row.organisationId}-${row.id}`;

const maxUploadWriteMs = 120_000;
// A remote PUT can land after the client times out. Give it an hour to land before purging.
export const UNCERTAIN_WRITE_WINDOW = 3_600_000;
// Protect the timeout-to-finaliser gap even if the process stops before recording the outcome.
export const uploadWriteLease = () =>
  new Date(Date.now() + maxUploadWriteMs + UNCERTAIN_WRITE_WINDOW);
export const uploadWriteDeadline = (lease: Date) =>
  new Date(lease.valueOf() - UNCERTAIN_WRITE_WINDOW);

function remainingWriteTime(deadline: Date) {
  const remaining = deadline.valueOf() - Date.now();
  if (remaining <= 0) throw new Error("Upload write lease expired.");
  return remaining;
}

async function unlinkIfPresent(path: string) {
  try {
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function putRemote(
  client: Bun.S3Client,
  key: string,
  bytes: Uint8Array,
  deadline = new Date(Date.now() + maxUploadWriteMs),
): Promise<PutOutcome> {
  let url: string;
  let signal: AbortSignal;
  try {
    const remaining = remainingWriteTime(deadline);
    url = client.presign(key, { method: "PUT", expiresIn: Math.ceil(remaining / 1000) });
    signal = AbortSignal.timeout(remainingWriteTime(deadline));
  } catch {
    return "refused";
  }
  try {
    const response = await fetch(url, {
      method: "PUT",
      body: new Uint8Array(bytes),
      redirect: "error",
      signal,
    });
    void response.body?.cancel().catch(() => undefined);
    if (response.ok) return "written";
    return response.status >= 500 || response.status === 408 ? "unknown" : "refused";
  } catch {
    return "unknown";
  }
}

export function storage(env: NodeJS.ProcessEnv): BlobStore {
  if (env.STORAGE_DRIVER === "s3") {
    const client = new Bun.S3Client({
      bucket: required(env, "S3_BUCKET"),
      endpoint: env.S3_ENDPOINT || undefined,
      region: env.S3_REGION || undefined,
      accessKeyId: env.S3_ACCESS_KEY_ID || undefined,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY || undefined,
      sessionToken: env.S3_SESSION_TOKEN || undefined,
    });
    return {
      put: (key, bytes, deadline) => putRemote(client, key, bytes, deadline),
      async get(key, signal) {
        if (!signal) return client.file(key).bytes();
        const response = await fetch(client.presign(key, { method: "GET" }), {
          redirect: "error",
          signal,
        });
        if (!response.ok) {
          void response.body?.cancel().catch(() => undefined);
          throw new Error("Object storage read failed.");
        }
        return new Uint8Array(await response.arrayBuffer());
      },
      async range(key, offset, length) {
        return client
          .file(key)
          .slice(offset, offset + length)
          .bytes();
      },
      async delete(key) {
        await client.delete(key);
      },
    };
  }
  if (env.STORAGE_DRIVER && env.STORAGE_DRIVER !== "local") {
    throw new Error("STORAGE_DRIVER must be local or s3");
  }
  const directory = resolve(env.STORAGE_PATH || ".data/blobs");
  return {
    async put(key, bytes, deadline) {
      const path = join(directory, key);
      const staged = `${path}.pending`;
      let outcome: PutOutcome = "refused";
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const signal = deadline ? AbortSignal.timeout(remainingWriteTime(deadline)) : undefined;
        const file = await open(staged, "wx", 0o600);
        try {
          await file.writeFile(bytes, { signal });
          // Check the deadline immediately before making the completed file visible.
          if (deadline) remainingWriteTime(deadline);
          try {
            linkSync(staged, path);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== "EPERM" && code !== "ENOTSUP") throw error;
            console.warn(
              "Local object storage cannot publish by hard link. Using an exclusive copy.",
              code,
            );
            copyFileSync(staged, path, constants.COPYFILE_EXCL);
          }
          outcome = "written";
        } finally {
          try {
            await file.close();
          } finally {
            await unlinkIfPresent(staged);
          }
        }
      } catch (error) {
        // A failure removing the staged name cannot undo a completed publish.
        const code = (error as NodeJS.ErrnoException).code;
        if (code) console.warn("Local object storage could not complete an upload.", code);
      }
      return outcome;
    },
    async get(key, signal) {
      return readFile(join(directory, key), { signal });
    },
    async range(key, offset, length) {
      const file = await open(join(directory, key), "r");
      try {
        const buffer = Buffer.alloc(length);
        let count = 0;
        while (count < length) {
          const { bytesRead } = await file.read(buffer, count, length - count, offset + count);
          if (!bytesRead) break;
          count += bytesRead;
        }
        return buffer.subarray(0, count);
      } finally {
        await file.close();
      }
    },
    async delete(key) {
      const path = join(directory, key);
      await unlinkIfPresent(`${path}.pending`);
      await unlinkIfPresent(path);
    },
  };
}

export const storageOperation = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: () => new Error("Object storage operation failed") });

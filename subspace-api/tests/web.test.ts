import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, Layer, Scope } from "effect";
import { server } from "../src/api";
import { config } from "../src/config";
import { Database } from "../src/db";
import { stubResources } from "./stub-resources";

// Serves a small built app from WEB_DIR through the real `server()` and checks it stays behind
// the API: deep links get index.html, API paths keep the API's answers, assets are cached.

function freePort() {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const { port } = probe;
  probe.stop(true);
  return port!;
}

const failing = new Proxy(
  {},
  { get: () => () => Effect.fail(new Error("The stub database has no rows.")) },
) as unknown as (typeof Database)["Service"];

const index = "<!doctype html><title>Subspace</title>";
const script = "console.log('app');";
const root = mkdtempSync(join(tmpdir(), "subspace-web-"));
const directory = join(root, "dist");
mkdirSync(join(directory, "assets"), { recursive: true });
mkdirSync(join(directory, "nested"));
writeFileSync(join(directory, "index.html"), index);
writeFileSync(join(directory, "assets", "index-C0ffee12.js"), script);
writeFileSync(join(directory, "theme-init.js"), "document.documentElement.dataset.theme='dark';");
writeFileSync(join(directory, "favicon.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
writeFileSync(join(directory, "nested", "file.txt"), "nested");
// Outside WEB_DIR: no request may reach it.
writeFileSync(join(root, "secret.txt"), "outside");

const base = {
  DATABASE_URL: "postgresql://subspace@127.0.0.1/subspace",
  AUTH_PROVIDERS: "dev",
  ENABLE_DEV_AUTH: "true",
  NODE_ENV: "development",
};
const withApp = freePort();
const withoutApp = freePort();
let scope: Scope.Closeable;

beforeAll(async () => {
  scope = await Effect.runPromise(Scope.make());
  const key = crypto.getRandomValues(new Uint8Array(32));
  const shared = stubResources(failing);
  for (const [port, env] of [
    [withApp, { ...base, WEB_DIR: directory }],
    [withoutApp, base],
  ] as const) {
    await Effect.runPromise(
      Layer.buildWithScope(server(config({ ...env, PORT: String(port) }), key, { shared }), scope),
    );
  }
});
afterAll(async () => {
  await Effect.runPromise(Scope.close(scope, Exit.void));
  rmSync(root, { recursive: true, force: true });
});

const call = (port: number, path: string, init: RequestInit = {}) =>
  fetch(`http://127.0.0.1:${port}${path}`, { ...init, signal: AbortSignal.timeout(5000) });

describe("WEB_DIR", () => {
  test("is off when unset and refused at start when it holds no app", () => {
    expect(config(base).web.directory).toBeNull();
    expect(config({ ...base, WEB_DIR: directory }).web.directory).toBe(directory);
    expect(() => config({ ...base, WEB_DIR: join(root, "missing") })).toThrow(
      "WEB_DIR must name the built web app's directory",
    );
    expect(() => config({ ...base, WEB_DIR: join(directory, "nested") })).toThrow(
      "WEB_DIR must hold the built web app's index.html",
    );
    expect(() => config({ ...base, WEB_DIR: join(directory, "index.html") })).toThrow(
      "WEB_DIR must name the built web app's directory",
    );
  });
});

describe("the web app", () => {
  test("app routes get index.html, revalidated on every use", async () => {
    for (const path of [
      "/",
      "/sign-in",
      "/auth/callback?code=abc&state=xyz",
      "/issues/ABC-1",
      "/admin/people?x=y",
      "/nested",
    ]) {
      const response = await call(withApp, path);
      expect([path, response.status]).toEqual([path, 200]);
      expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(response.headers.get("cache-control")).toBe("no-cache");
      expect(await response.text()).toBe(index);
    }
    const head = await call(withApp, "/issues/ABC-1", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await head.text()).toBe("");
  });

  test("hashed assets are immutable and public files are revalidated", async () => {
    const asset = await call(withApp, "/assets/index-C0ffee12.js");
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await asset.text()).toBe(script);
    for (const path of ["/theme-init.js", "/favicon.svg", "/index.html"]) {
      const response = await call(withApp, path);
      expect([path, response.status, response.headers.get("cache-control")]).toEqual([
        path,
        200,
        "no-cache",
      ]);
    }
    const etag = asset.headers.get("etag");
    expect(etag).toBeTruthy();
    const unchanged = await call(withApp, "/assets/index-C0ffee12.js", {
      headers: { "If-None-Match": etag! },
    });
    expect(unchanged.status).toBe(304);
  });

  test("a missing asset is a plain 404, never index.html", async () => {
    for (const path of ["/assets/index-Missing0.js", "/assets", "/assets/"]) {
      const response = await call(withApp, path);
      expect([path, response.status]).toEqual([path, 404]);
      expect(await response.text()).not.toContain("<title>");
    }
  });

  test("no directory listing and no path outside WEB_DIR", async () => {
    for (const path of [
      "/%2e%2e/secret.txt",
      "/..%2fsecret.txt",
      "/assets/..%2f..%2fsecret.txt",
      "/%2e%2e%2f%2e%2e%2fsecret.txt",
      "/nested/",
    ]) {
      const body = await (await call(withApp, path)).text();
      expect([path, body]).not.toEqual([path, "outside"]);
      expect(body).not.toContain("file.txt");
    }
    expect(await (await call(withApp, "/nested/file.txt")).text()).toBe("nested");
  });

  test("API paths keep the API's answers, as without the app", async () => {
    for (const port of [withApp, withoutApp]) {
      // The stub database is down, so the health check reports it: the API answered.
      const health = await call(port, "/health");
      expect(health.status).toBe(503);
      expect(health.headers.get("content-type")).toContain("json");
      const openapi = await call(port, "/openapi.json");
      expect(openapi.headers.get("content-type")).toContain("application/json");
      expect((await call(port, "/api/v1/me")).status).toBe(401);
    }
    for (const [method, path] of [
      ["GET", "/api"],
      ["GET", "/api/"],
      ["GET", "/api/v1/no-such-route"],
      ["GET", "/api/v1/fleets/alpha/no-such-route"],
      ["GET", "/mcp/no-such-route"],
      ["GET", "/health/no-such-route"],
      ["GET", "/openapi.json/no-such-route"],
      ["HEAD", "/api/v1/no-such-route"],
      ["POST", "/"],
      ["POST", "/issues/ABC-1"],
    ] as const) {
      const [served, plain] = await Promise.all([
        call(withApp, path, { method }),
        call(withoutApp, path, { method }),
      ]);
      expect([method, path, served.status]).toEqual([method, path, plain.status]);
      expect(served.headers.get("content-type")).toBe(plain.headers.get("content-type"));
      expect(await served.text()).toBe(await plain.text());
    }
    // An API problem keeps its problem+json shape.
    const problem = await call(withApp, "/api/v1/fleets");
    expect(problem.status).toBe(401);
    expect(problem.headers.get("content-type")).toContain("application/problem+json");
  });

  test("without WEB_DIR the API serves no app", async () => {
    for (const path of ["/", "/issues/ABC-1", "/index.html", "/assets/index-C0ffee12.js"]) {
      expect([path, (await call(withoutApp, path)).status]).toEqual([path, 404]);
    }
  });
});

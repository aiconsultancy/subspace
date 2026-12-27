import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, Layer, Scope } from "effect";
import { server } from "../src/api";
import { config } from "../src/config";
import { Database } from "../src/db";
import { appHeaders, clientConfig } from "../src/web";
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

const index = "<!doctype html><html><head><title>Subspace</title></head><body></body></html>";
const script = "console.log('app');";
const root = mkdtempSync(join(tmpdir(), "subspace-web-"));
const directory = join(root, "dist");
mkdirSync(join(directory, "assets"), { recursive: true });
mkdirSync(join(directory, "nested"));
mkdirSync(join(directory, "assets", "mermaid"));
writeFileSync(join(directory, "assets", "mermaid", "index.html"), index);
writeFileSync(join(directory, "assets", "mermaid", "render.js"), script);
writeFileSync(join(directory, "assets", "mermaid", "mermaid.min.js"), script);
writeFileSync(join(directory, "index.html"), index);
writeFileSync(join(directory, "assets", "index-C0ffee12.js"), script);
writeFileSync(join(directory, "theme-init.js"), "document.documentElement.dataset.theme='dark';");
writeFileSync(join(directory, "favicon.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
writeFileSync(join(directory, "manifest.webmanifest"), "{}");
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
const tabPort = freePort();
const tab = "<html>Project files</html>";
writeFileSync(join(directory, "teams-files.html"), tab);
const tabConfig = {
  tenantId: crypto.randomUUID(),
  audience: crypto.randomUUID(),
  clientSecret: crypto.randomUUID(),
  organisationId: crypto.randomUUID(),
  fleetId: crypto.randomUUID(),
  officerId: crypto.randomUUID(),
  projectId: crypto.randomUUID(),
  chatId: "19:files@thread.v2",
};
const withoutApp = freePort();
const withPairing = freePort();
let scope: Scope.Closeable;

beforeAll(async () => {
  scope = await Effect.runPromise(Scope.make());
  const key = crypto.getRandomValues(new Uint8Array(32));
  const shared = stubResources(failing);
  for (const [port, env] of [
    [withApp, { ...base, WEB_DIR: directory }],
    [withoutApp, base],
    [tabPort, { ...base, WEB_DIR: directory, TEAMS_FILES: JSON.stringify(tabConfig) }],
    [
      withPairing,
      {
        ...base,
        AUTH_PROVIDERS: "dev,pairing",
        DEVICE_TOKEN_AUDIENCE: "https://api.example.test",
        WEB_PUBLIC_ORIGIN: "https://web.example.test",
        WEB_DIR: directory,
      },
    ],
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

describe("Teams tab hosting", () => {
  test("only the configured entry point accepts a Teams frame", async () => {
    expect((await call(withApp, "/teams-files.html")).status).toBe(404);
    const response = await call(tabPort, "/teams-files.html?configure=true");
    expect(await response.text()).toBe(tab);
    expect(response.headers.get("content-security-policy")).toContain(
      "frame-ancestors https://teams.microsoft.com",
    );
    expect(response.headers.has("x-frame-options")).toBe(false);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const main = await call(tabPort, "/issues");
    expect(main.headers.get("content-security-policy")).toContain("frame-ancestors 'self'");
    expect(main.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  });
  test("the tab cannot reuse the API token audience", () => {
    expect(() =>
      config({
        ...base,
        TEAMS_FILES: JSON.stringify(tabConfig),
        ENTRA_AUDIENCE: tabConfig.audience,
      }),
    ).toThrow("own Entra audience");
  });
});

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
    for (const path of [
      "/theme-init.js",
      "/favicon.svg",
      "/manifest.webmanifest",
      "/index.html",
      "/assets/mermaid/index.html",
      "/assets/mermaid/render.js",
      "/assets/mermaid/mermaid.min.js",
    ]) {
      const response = await call(withApp, path);
      expect([path, response.status, response.headers.get("cache-control")]).toEqual([
        path,
        200,
        "no-cache",
      ]);
    }
    const manifest = await call(withApp, "/manifest.webmanifest");
    expect(manifest.headers.get("content-type")).toContain("application/manifest+json");
    const etag = asset.headers.get("etag");
    expect(etag).toBeTruthy();
    const unchanged = await call(withApp, "/assets/index-C0ffee12.js", {
      headers: { "If-None-Match": etag! },
    });
    expect(unchanged.status).toBe(304);
  });

  test("a missing asset is a plain 404, never index.html", async () => {
    for (const path of [
      "/assets/index-Missing0.js",
      "/assets/mermaid/missing.js",
      "/assets",
      "/assets/",
    ]) {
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

  test("a desktop form POST transfers the invite in an uncached page only", async () => {
    const invite = `spair1.${"a".repeat(64)}`;
    const headers = {
      Origin: "http://127.0.0.1:5555",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Dest": "document",
      "Content-Type": "application/x-www-form-urlencoded",
    };
    const request = {
      method: "POST",
      body: `invite=${invite}`,
      headers,
    };
    const response = await call(withPairing, "/pair", request);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toContain(
      `<meta name="subspace-desktop-invite" content="${invite}">`,
    );
    expect(await (await call(withPairing, "/pair")).text()).toBe(index);
    expect((await call(withApp, "/pair", request)).status).toBe(404);

    const indexPath = join(directory, "index.html");
    writeFileSync(indexPath, index.replace("Subspace", "Updated build"));
    try {
      expect(await (await call(withPairing, "/pair", request)).text()).toContain(
        "<title>Updated build</title>",
      );
    } finally {
      writeFileSync(indexPath, index);
    }

    for (const header of [
      { Origin: "https://example.test" },
      { "Sec-Fetch-Mode": "cors" },
      { "Sec-Fetch-Dest": "iframe" },
    ]) {
      const refused = await call(withPairing, "/pair", {
        ...request,
        headers: { ...headers, ...header },
      });
      expect(refused.status).toBe(400);
      expect(await refused.text()).not.toContain(invite);
    }
  });

  test("without WEB_DIR the API serves no app", async () => {
    for (const path of ["/", "/issues/ABC-1", "/index.html", "/assets/index-C0ffee12.js"]) {
      expect([path, (await call(withoutApp, path)).status]).toEqual([path, 404]);
    }
  });
});

const workos = { AUTH_PROVIDERS: "workos", WORKOS_CLIENT_ID: "client_EXAMPLE" };
const entra = {
  AUTH_PROVIDERS: "entra",
  ENTRA_TENANT_ID: "00000000-0000-4000-8000-000000000002",
  ENTRA_CLIENT_ID: "00000000-0000-4000-8000-000000000001",
  ENTRA_AUDIENCE: "00000000-0000-4000-8000-000000000003",
};
const workosProvider = { kind: "workos", clientId: "client_EXAMPLE", apiHostname: null } as const;
const entraProvider = {
  kind: "entra",
  clientId: "00000000-0000-4000-8000-000000000001",
  tenantId: "00000000-0000-4000-8000-000000000002",
  scope: "api://00000000-0000-4000-8000-000000000003/API.Access",
} as const;
const signIn = (env: NodeJS.ProcessEnv) =>
  clientConfig(config({ DATABASE_URL: base.DATABASE_URL, ...env }));

describe("/config.json", () => {
  test("lists each provider that accepts sign-in, in AUTH_PROVIDERS order", () => {
    expect(signIn(workos)).toEqual({ version: 1, providers: [workosProvider], pairing: false });
    expect(signIn({ ...workos, WEB_WORKOS_API_HOSTNAME: "Auth.Example.com" })).toEqual({
      version: 1,
      providers: [{ ...workosProvider, apiHostname: "auth.example.com" }],
      pairing: false,
    });
    expect(signIn(entra)).toEqual({ version: 1, providers: [entraProvider], pairing: false });
    expect(signIn({ ...entra, ENTRA_SCOPE: "Tracker.Use" }).providers).toEqual([
      { ...entraProvider, scope: "api://00000000-0000-4000-8000-000000000003/Tracker.Use" },
    ]);
    expect(
      signIn({ ...entra, WEB_ENTRA_SCOPE: "api://subspace.example.com/API.Access" }).providers,
    ).toEqual([{ ...entraProvider, scope: "api://subspace.example.com/API.Access" }]);
    const pairing = { DEVICE_TOKEN_AUDIENCE: "https://subspace.example.com" };
    expect(
      signIn({ ...workos, ...entra, ...pairing, AUTH_PROVIDERS: "entra,pairing,workos" }),
    ).toEqual({ version: 1, providers: [entraProvider, workosProvider], pairing: true });
    // WorkOS sign-in turned off: only paired devices sign in.
    expect(
      signIn({
        ...workos,
        ...pairing,
        AUTH_PROVIDERS: "workos,pairing",
        WORKOS_SIGN_IN_ENABLED: "false",
      }),
    ).toEqual({ version: 1, providers: [], pairing: true });
  });

  test("lists development sign-in only where it is enabled", () => {
    expect(signIn({ ...workos, ENABLE_DEV_AUTH: "true", NODE_ENV: "development" })).toEqual({
      version: 1,
      providers: [workosProvider],
      pairing: false,
    });
    expect(
      signIn({ ...workos, AUTH_PROVIDERS: "dev,workos", ENABLE_DEV_AUTH: "true" }).providers,
    ).toEqual([{ kind: "dev" }, workosProvider]);
  });

  test("never holds a secret", () => {
    const secrets = {
      WORKOS_API_KEY: "sk_example_workos_api_key_value",
      IRC_CREDENTIAL_SECRET: "an example credential secret of at least 32 bytes",
      IRC_AUTH_HOOK_TOKEN: "an-example-hook-token-of-at-least-32-bytes",
      IRC_AUTH_ORGANISATION: "dev:local",
      IRC_AUTH_SERVERS: "irc.example.com:6697",
      GITHUB_WEBHOOK_SECRET: "an-example-webhook-secret-value",
      GITHUB_ORGANISATION_ID: "00000000-0000-4000-8000-0000000000b1",
      FLEET_MANAGEMENT_SESSION_SECRET: "an example management secret of 32 bytes or more",
      DEVICE_TOKEN_AUDIENCE: "https://subspace.example.com",
      DEV_KEY_PATH: "/run/secrets/dev-signing-key",
    };
    const env = {
      ...workos,
      ...entra,
      ...secrets,
      AUTH_PROVIDERS: "workos,entra,pairing,dev",
      ENABLE_DEV_AUTH: "true",
    };
    const text = JSON.stringify(signIn(env));
    for (const value of [...Object.values(secrets), base.DATABASE_URL]) {
      expect([value, text.includes(value)]).toEqual([value, false]);
    }
    expect(signIn(env)).toEqual({
      version: 1,
      providers: [workosProvider, entraProvider, { kind: "dev" }],
      pairing: true,
    });
  });

  test("refuses web settings for a provider that is off, or malformed", () => {
    const refused: [NodeJS.ProcessEnv, string][] = [
      [{ ...entra, WEB_WORKOS_API_HOSTNAME: "auth.example.com" }, "needs workos"],
      [{ ...workos, WEB_ENTRA_SCOPE: "api://example/API.Access" }, "needs entra"],
      [{ ...workos, WEB_WORKOS_API_HOSTNAME: "https://auth.example.com" }, "host name"],
      [{ ...workos, WEB_WORKOS_API_HOSTNAME: "auth.example.com/path" }, "host name"],
      [{ ...workos, WEB_WORKOS_API_HOSTNAME: "auth.example.com:443" }, "host name"],
      [{ ...workos, WEB_WORKOS_API_HOSTNAME: "localhost" }, "host name"],
      [{ ...entra, WEB_ENTRA_SCOPE: "api://example/API.Access openid" }, "one scope"],
    ];
    for (const [env, message] of refused) {
      expect(() => config({ DATABASE_URL: base.DATABASE_URL, ...env })).toThrow(message);
    }
  });

  test("is served, never cached, with or without the app", async () => {
    for (const port of [withApp, withoutApp]) {
      const response = await call(port, "/config.json");
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.get("cache-control")).toBe("no-cache");
      expect(await response.json()).toEqual({
        version: 1,
        providers: [{ kind: "dev" }],
        pairing: false,
      });
    }
  });
});

describe("the app's security headers", () => {
  const policy = (env: NodeJS.ProcessEnv) =>
    appHeaders(config({ DATABASE_URL: base.DATABASE_URL, ...env }))["Content-Security-Policy"] ??
    "";

  test("allow only the sign-in hosts that are on", () => {
    expect(policy(base)).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; frame-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
    );
    const both = policy({ ...workos, ...entra, AUTH_PROVIDERS: "workos,entra" });
    expect(both).toContain(
      "connect-src 'self' https://api.workos.com https://login.microsoftonline.com;",
    );
    expect(both).toContain(
      "frame-src 'self' blob: https://api.workos.com https://login.microsoftonline.com;",
    );
    const custom = policy({ ...workos, WEB_WORKOS_API_HOSTNAME: "auth.example.com" });
    expect(custom).toContain("connect-src 'self' https://auth.example.com;");
    expect(custom).not.toContain("api.workos.com");
  });

  test("are on the app's pages and files, not on the API's answers", async () => {
    for (const path of ["/", "/issues/ABC-1", "/assets/index-C0ffee12.js", "/assets/missing.js"]) {
      const response = await call(withApp, path);
      expect([path, response.headers.get("content-security-policy")]).toEqual([path, policy(base)]);
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
      expect(response.headers.get("x-frame-options")).toBe("SAMEORIGIN");
      expect(response.headers.get("permissions-policy")).toContain("camera=()");
      expect(response.headers.get("cross-origin-opener-policy")).toBe("same-origin-allow-popups");
    }
    for (const path of ["/api/v1/me", "/openapi.json", "/config.json"]) {
      const response = await call(withApp, path);
      expect([path, response.headers.get("content-security-policy")]).toEqual([path, null]);
    }
  });
});

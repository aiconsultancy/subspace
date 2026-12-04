import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { server } from "@/test/msw-server.ts";

import { loadRuntimeConfig, parseRuntimeConfig } from "./runtime-config.ts";

describe("parseRuntimeConfig", () => {
  it("reads every provider in order and ignores unknown keys", () => {
    const result = parseRuntimeConfig({
      version: 1,
      providers: [
        {
          kind: "workos",
          clientId: "client_EXAMPLE",
          apiHostname: null,
          extra: 1,
        },
        {
          kind: "entra",
          clientId: "00000000-0000-4000-8000-000000000001",
          tenantId: "00000000-0000-4000-8000-000000000002",
          scope: "api://00000000-0000-4000-8000-000000000003/API.Access",
        },
        { kind: "dev" },
        { kind: "future" },
      ],
      pairing: true,
      somethingNew: { nested: true },
    });

    expect(result).toStrictEqual({
      ok: true,
      config: {
        version: 1,
        pairing: true,
        providers: [
          { kind: "workos", clientId: "client_EXAMPLE", apiHostname: null },
          {
            kind: "entra",
            clientId: "00000000-0000-4000-8000-000000000001",
            tenantId: "00000000-0000-4000-8000-000000000002",
            scope: "api://00000000-0000-4000-8000-000000000003/API.Access",
          },
          { kind: "dev" },
          { kind: "pairing" },
        ],
      },
    });
  });

  it("signs in by pairing alone when no provider is listed", () => {
    expect(
      parseRuntimeConfig({ version: 1, providers: [], pairing: true }),
    ).toStrictEqual({
      ok: true,
      config: { version: 1, pairing: true, providers: [{ kind: "pairing" }] },
    });
  });

  it("keeps a custom AuthKit domain", () => {
    const result = parseRuntimeConfig({
      version: 1,
      providers: [
        {
          kind: "workos",
          clientId: "client_EXAMPLE",
          apiHostname: "auth.example.com",
        },
      ],
    });

    expect(result).toMatchObject({
      ok: true,
      config: {
        pairing: false,
        providers: [{ apiHostname: "auth.example.com" }],
      },
    });
  });

  it.each([
    [null, "The configuration is not a JSON object."],
    [
      { version: 2, providers: [] },
      "The configuration is a version this app does not read.",
    ],
    [{ version: 1 }, "The configuration lists no sign-in providers."],
    [
      { version: 1, providers: [] },
      "The configuration lists no sign-in providers.",
    ],
    [
      { version: 1, providers: [{ kind: "entra", clientId: "x" }] },
      "The configuration is incomplete: entra has no tenantId, scope.",
    ],
    [
      { version: 1, providers: [{ kind: "workos" }] },
      "The configuration is incomplete: workos has no clientId.",
    ],
  ])("refuses %j", (body, reason) => {
    expect(parseRuntimeConfig(body)).toStrictEqual({ ok: false, reason });
  });
});

describe("loadRuntimeConfig", () => {
  it("explains an HTTP failure", async () => {
    server.use(
      http.get("*/config.json", () => new HttpResponse(null, { status: 502 })),
    );

    await expect(loadRuntimeConfig()).resolves.toStrictEqual({
      ok: false,
      reason: "The configuration could not be loaded (HTTP 502).",
    });
  });

  it("explains a body that is not JSON", async () => {
    server.use(http.get("*/config.json", () => HttpResponse.text("<html>")));

    await expect(loadRuntimeConfig()).resolves.toStrictEqual({
      ok: false,
      reason: "The configuration could not be loaded or is not valid JSON.",
    });
  });
});

import { HttpHandler } from "msw";
import { describe, expect, it } from "vitest";

import { apiErrorFor } from "@/lib/api/errors.ts";

import { handlers } from "./handlers.ts";
import { readOnlySentence, readsByPost } from "./read-only.ts";
import { respond } from "./respond.ts";

const http = handlers.filter((handler) => handler instanceof HttpHandler);

/** Every request the mock API answers with a method other than GET. */
const others = http.flatMap(({ info }) => {
  const method = String(info.method);

  return method === "GET"
    ? []
    : [`${method} ${String(info.path).replace(/^\*/u, "")}`];
});

const writes = others.filter((name) => !readsByPost.has(name));

async function demoAnswer(name: string) {
  const [method = "", path = ""] = name.split(" ");

  return respond(
    new Request(`https://app.example.com${path.replaceAll(":", "a-")}`, {
      method,
      headers: { Authorization: "Bearer mock-admin" },
      body: method === "GET" ? null : "{}",
    }),
    { readOnly: true },
  );
}

describe("the read-only demo", () => {
  it("finds the mock API's writes", () => {
    expect(writes).toContain("POST /api/v1/issues/:reference/comments");
  });

  it.each(writes)("refuses %s", async (name) => {
    const response = await demoAnswer(name);
    const body: unknown = await response.json();
    const error = apiErrorFor(response.status, body);

    // The kind whose own sentence the app shows, keeping what was typed.
    expect(error.kind).toBe("refused");
    expect(error.message).toBe(readOnlySentence);
  });

  it.each([...readsByPost])("still answers %s, a read", async (name) => {
    expect(others).toContain(name);

    const response = await demoAnswer(name);

    expect(response.status).not.toBe(409);
  });

  it("refuses a write the mock API does not know", async () => {
    const response = await demoAnswer("PATCH /api/v1/added-later");

    expect(response.status).toBe(409);
  });

  it("answers reads as mock mode does", async () => {
    const response = await demoAnswer("GET /api/v1/me");

    await expect(response.json()).resolves.toMatchObject({
      displayName: "Ada Kim",
    });
  });
});

import { expect } from "bun:test";
import type { mcpEvidenceFixture } from "./mcp-evidence-fixture";

export async function crewFixture(api: Awaited<ReturnType<typeof mcpEvidenceFixture>>) {
  async function request<T>(
    token: string,
    method: string,
    path: string,
    body?: unknown,
    status = 200,
  ) {
    const response = await api.call(path, token, method, body);
    const text = await response.text();
    expect(response.status, text).toBe(status);
    return JSON.parse(text) as T;
  }
  async function tool<T>(token: string, name: string, args: object, failure = false) {
    const { result } = await request<{
      result: { isError: boolean; structuredContent: T; content: { text: string }[] };
    }>(token, "POST", "/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "subspace_" + name, arguments: args },
    });
    expect(result.isError, JSON.stringify(result.structuredContent)).toBe(failure);
    if (!failure) expect(JSON.parse(result.content[0]!.text)).toEqual(result.structuredContent);
    return result.structuredContent;
  }
  const signIn = async (email: string) =>
    (
      await request<{ accessToken: string }>("", "POST", "/api/v1/auth/dev/token", {
        email,
        organisation: "example-relay",
      })
    ).accessToken;
  const admin = await signIn("owner@example.test");
  for (const rank of ["captain", "crew"]) {
    await request(
      admin,
      "POST",
      "/api/v1/agents",
      {
        name: "Example-" + rank,
        rank,
        fleet: "example-fleet",
        ship: "Example ship",
        defaultModel: "example-model",
        serviceTokenClientId: rank + "@example.test",
      },
      201,
    );
  }
  const captain = await signIn("captain@example.test");
  const crew = await signIn("crew@example.test");
  return { admin, captain, crew, request, tool };
}

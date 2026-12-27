import { expect, test } from "bun:test";
import { largeArgument, matchesLargeArgument } from "../src/mcp-upload-request";

function accepts(name: string, fields: string) {
  const request = `{"params":{"name":"${name}","arguments":{${fields}}}}`;
  const payload = largeArgument(new TextEncoder().encode(request));
  const { params } = JSON.parse(request);
  return payload !== null && matchesLargeArgument(params.name, params.arguments, payload);
}

test("a superseded content field cannot claim the document allowance", () => {
  const large = "x".repeat(300_000);
  for (const replacement of ["", "short"]) {
    expect(
      accepts("subspace_create_document", `"content":"${large}","content":"${replacement}"`),
    ).toBe(false);
  }
});

test("fully escaped document content can fill the character limit", () => {
  const escaped = "\\u754c".repeat(200_000);
  for (const kind of ["document", "project_document"])
    for (const name of [`subspace_create_${kind}`, `subspace_update_${kind}`]) {
      expect([name, accepts(name, `"content":"${escaped}"`)]).toEqual([name, true]);
      expect([name, accepts(name, `"content":"${escaped}x"`)]).toEqual([name, false]);
    }
});

test("uploads in the document size range still use their base64 allowance", () => {
  const data = "YQAA".repeat(75_000);
  expect(accepts("subspace_create_attachment", `"base64":"${data}"`)).toBe(true);
});

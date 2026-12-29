import { expect, test } from "bun:test";
import { pairingLink, redeemFleet, validateFleet } from "./pairing";

import { connect } from "./terminal";

const fleetId = "1b7b7ef8-64ec-42b2-82e5-0ebf23e9c801";
const pairingId = "5a57a899-ec52-4847-bf28-e2192809560f";
const endpoint = `https://api.example.test/api/v1/fleets/${fleetId}/opencode-pairings/redeem`;
const code = "c".repeat(43);
const invite = `${endpoint}#${code}`;

function paired() {
  return {
    pairingId,
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    servers: ["aster", "birch", "cedar", "dune", "elm"].map((id, index) => ({
      id: `officer-code-${id}`,
      name: id,
      origin: `https://${id}.fleet.example.test`,
      ...(id === "aster" && { crew: ["Aster Pilot", "Aster Engineer"] }),
      password: `sp1.${pairingId.replaceAll("-", "")}.${String(index).repeat(43)}`,
    })),
  };
}

test("redeems one fleet code without putting it in the request URL", async () => {
  const result = await redeemFleet(invite, async (url, init) => {
    expect(url).toBe(endpoint);
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    expect(init?.body).toBe(JSON.stringify({ code }));
    return Response.json(paired());
  });
  expect(result.key).toBe(`https://api.example.test/${fleetId}`);
  expect(result.servers).toHaveLength(5);
  expect(result.servers.map(({ crew }) => crew)).toEqual([
    ["Aster Pilot", "Aster Engineer"], undefined, undefined, undefined, undefined,
  ]);
});

test("rejects untrusted link forms and invalid bundles", () => {
  expect(pairingLink(invite.replace("https:", "http:"))).toBeUndefined();
  expect(pairingLink(invite.replace("api.example.test", "login@api.example.test"))).toBeUndefined();
  expect(pairingLink(`${endpoint}?code=${code}`)).toBeUndefined();

  const reply = paired();
  expect(validateFleet({ ...reply, servers: [...reply.servers, reply.servers[0]] })).toBeUndefined();
  expect(validateFleet({ ...reply, expiresAt: new Date(0).toISOString() })).toBeUndefined();
  expect(validateFleet({
    ...reply,
    servers: [{ ...reply.servers[0], origin: "https://aster.fleet.example.test/path" }],
  })).toBeUndefined();
});

test("keeps the configured HTTPS port in the API origin and redemption URL", () => {
  const parsed = pairingLink(invite.replace("api.example.test", "api.example.test:8443"));
  expect(parsed?.origin).toBe("https://api.example.test:8443");
  expect(parsed?.endpoint).toBe(endpoint.replace("api.example.test", "api.example.test:8443"));
});

test("the CLI confirms the API, then passes just the selected password to OpenCode", async () => {
  const reply = paired();
  reply.servers[1]!.name = "Birch\u001b[0m\n";
  const prompts: string[] = [];
  const answers = [invite, "yes", "x", "6", "2"];
  const status = await connect(async (prompt, hidden) => {
    expect(Boolean(hidden)).toBe(!prompts.length);
    prompts.push(prompt);
    return answers.shift()!;
  }, (args, env) => {
    expect(args).toEqual(["--server", reply.servers[1]!.origin, "--session", "ses_fixture"]);
    expect(env).toEqual({ OPENCODE_PASSWORD: reply.servers[1]!.password });
    return 17;
  }, "ses_fixture", (link) => redeemFleet(link, async () => Response.json(reply)));
  expect(status).toBe(17);
  expect(prompts[1]).toContain("https://api.example.test");
  expect(prompts[2]).toContain("birch.fleet.example.test");
  expect(prompts.join("")).not.toContain(code);
  expect(prompts.join("")).not.toContain("sp1.");
  expect(prompts.join("")).not.toContain("\u001b");
});

test("declining confirmation does not spend the code or launch OpenCode", async () => {
  const answers = [invite, ""];
  const fail = () => { throw new Error("unexpected call"); };
  expect(await connect(async () => answers.shift()!, fail, undefined, fail)).toBe(0);
});

test("invalid links and used codes never launch OpenCode", async () => {
  const launch = () => { throw new Error("unexpected launch"); };
  for (const [link, status, message] of [
    ["invalid", 200, "Copy a fleet"],
    [invite, 404, "expired"],
  ] as const) {
    const answers = [link, "y", "6"];
    await expect(connect(async () => answers.shift()!, launch, undefined,
      (link) => redeemFleet(link, async () => Response.json(paired(), { status })),
    )).rejects.toThrow(message);
  }
});

test("cancelling after a typo does not launch a ship", async () => {
  const answers = [invite, "yes", "0", ""];
  const result = await connect(async () => answers.shift()!, () => {
    throw new Error("unexpected launch");
  }, undefined, (link) => redeemFleet(link, async () => Response.json(paired())));
  expect(result).toBe(0);
});

test("expiry while choosing a ship prevents launch", async () => {
  const answers = [invite, "yes", "1"];
  await expect(connect(async () => answers.shift()!, () => {
    throw new Error("unexpected launch");
  }, undefined, async () => ({ ...paired(), key: "test", expiresAt: new Date(0).toISOString() })))
    .rejects.toThrow("fresh link");
});

test.each(["enter", "interrupt"])("cancellation after redemption by %s leaves a safe revocation reference", async (mode) => {
  const prompts: string[] = [];
  let issued = 0;
  const result = connect(async (prompt) => {
    prompts.push(prompt);
    if (prompts.length === 1) return invite;
    if (prompts.length === 2) return "y";
    if (mode === "interrupt") throw new DOMException("Cancelled", "AbortError");
    return "";
  }, () => { throw new Error("unexpected launch"); }, undefined, (link) =>
    redeemFleet(link, async () => {
      issued++;
      return Response.json(paired());
    }));
  if (mode === "interrupt") await expect(result).rejects.toThrow("Cancelled");
  else expect(await result).toBe(0);
  expect(issued).toBe(1);
  expect(prompts[1]).toContain("every ship");
  expect(prompts[2]).toContain(fleetId);
  expect(prompts[2]).toContain(pairingId);
  expect(prompts[2]).toContain("revoke");
  expect(prompts.join("")).not.toContain(code);
  expect(prompts.join("")).not.toContain("sp1.");
});

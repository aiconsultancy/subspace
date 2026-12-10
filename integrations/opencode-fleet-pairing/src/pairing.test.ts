import { expect, test } from "bun:test";
import { pairingLink, redeemFleet, validateFleet } from "./pairing";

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

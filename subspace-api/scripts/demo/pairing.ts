import { createPrivateKey, randomUUID, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SignJWT } from "jose";
import { client } from "./api";

async function temporaryIdentity(audience: string, kind: "agent" | "device") {
  const dir = await mkdtemp(join(tmpdir(), "subspace-demo-"));
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  try {
    const command = Bun.spawn(
      [
        "openssl",
        "req",
        "-new",
        "-x509",
        "-newkey",
        "ed25519",
        "-noenc",
        "-days",
        "1",
        "-subj",
        "/CN=Temporary Subspace demo seeder",
        "-keyout",
        keyPath,
        "-out",
        certPath,
      ],
      { stderr: "ignore", stdout: "ignore" },
    );
    if ((await command.exited) !== 0)
      throw new Error("Could not make a temporary demo credential.");
    const certificate = await readFile(certPath, "utf8");
    const key = createPrivateKey(await readFile(keyPath));
    const fingerprint = new X509Certificate(certificate).fingerprint256
      .replaceAll(":", "")
      .toLowerCase();
    const issuer = `subspace-${kind}`;
    return {
      certificate,
      api: client(() =>
        new SignJWT({})
          .setProtectedHeader({ alg: "EdDSA", typ: `${issuer}+jwt`, kid: fingerprint })
          .setIssuer(issuer)
          .setSubject(fingerprint)
          .setAudience(audience)
          .setIssuedAt()
          .setExpirationTime("1m")
          .setJti(randomUUID())
          .sign(key),
      ),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function pairedDemo() {
  const invite = (await Bun.stdin.text()).trim();
  if (!/^spair1\.[\w-]{64}$/.test(invite))
    throw new Error("A pending owner invite is required on standard input.");
  const unauthenticated = client();
  const probe = await unauthenticated.get<{ deviceToken: { audience: string } | null }>("/pairing");
  if (!probe.deviceToken) throw new Error("The local API has not enabled workstation pairing.");
  const audience = probe.deviceToken.audience;
  async function redeem(invite: string) {
    const { certificate, api } = await temporaryIdentity(audience, "device");
    const { credentialId, memberId } = await unauthenticated.write<{
      credentialId: string;
      memberId: string;
    }>("POST", "/pairing/redeem", { invite, certificate, label: "Temporary demo seeder" });
    return { api, credentialId, userId: memberId };
  }
  const owner = await redeem(invite);
  const revoke: string[] = [];
  const { api } = owner;
  return {
    owner,
    async person(email: string, displayName: string) {
      const members = await api.all<{ id: string; email: string | null }>("/users");
      const existing = members.find((member) => member.email === email);
      const { invite } = await api.write<{ invite: string }>(
        "POST",
        "/pairing/invites",
        existing ? { memberId: existing.id } : { email, displayName },
      );
      return redeem(invite);
    },
    async agent(userId: string) {
      const audience = process.env.AGENT_TOKEN_AUDIENCE;
      if (!audience) throw new Error("The local API has not configured signed agent access.");
      const { certificate, api: agent } = await temporaryIdentity(audience, "agent");
      const path = `/agents/${userId}/credentials`;
      const { id } = await api.write<{ id: string }>("POST", path, {
        certificate,
        scopes: ["api"],
        label: "Temporary demo seeder",
      });
      revoke.push(`${path}/${id}`);
      return { api: agent, userId };
    },
    async close() {
      try {
        await Promise.all(revoke.map((path) => api.write("DELETE", path, undefined)));
      } finally {
        await api.write("DELETE", `/me/devices/${owner.credentialId}`, undefined);
      }
    },
  };
}

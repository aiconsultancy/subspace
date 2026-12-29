import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";

export async function listen(t, server) {
  const sockets = new Set();
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => {
    for (const socket of sockets) socket.destroy();
    server.close(resolve);
  }));
  return server.address().port;
}

// Generate a short-lived self-signed certificate using only Node built-ins.
export function tlsCredentials() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  function der(tag, ...parts) {
    const contents = Buffer.concat(parts);
    const length = contents.length;
    const encoded = length < 128 ? [length] : length < 256 ? [0x81, length] : [0x82, length >> 8, length & 255];
    return Buffer.concat([Buffer.from([tag, ...encoded]), contents]);
  }
  const oid = hex => der(0x06, Buffer.from(hex, "hex"));
  const sequence = (...parts) => der(0x30, ...parts);
  const bytes = (...contents) => Buffer.from(contents);
  const name = sequence(der(0x31, sequence(oid("550403"), der(0x0c, Buffer.from("127.0.0.1")))));
  const timestamp = offset => Buffer.from(new Date(Date.now() + offset).toISOString()
    .replace(/[-:]|\.\d{3}/g, "").replace("T", "").slice(2));
  const algorithm = sequence(oid("2a864886f70d01010b"), der(0x05));
  const san = sequence(oid("551d11"), der(0x04, sequence(der(0x87, bytes(127, 0, 0, 1)))));
  const tbs = sequence(
    der(0xa0, der(0x02, bytes(2))), der(0x02, bytes(1)), algorithm, name,
    sequence(der(0x17, timestamp(-60_000)), der(0x17, timestamp(60 * 60_000))), name,
    publicKey.export({ type: "spki", format: "der" }), der(0xa3, sequence(san)),
  );
  const cert = sequence(tbs, algorithm, der(0x03, bytes(0), sign("sha256", tbs, privateKey)));
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }),
    cert: ["-----BEGIN CERTIFICATE-----", ...cert.toString("base64").match(/.{1,64}/g),
      "-----END CERTIFICATE-----", ""].join("\n"),
  };
}

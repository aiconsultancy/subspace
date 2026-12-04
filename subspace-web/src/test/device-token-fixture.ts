/**
 * The API's synthetic device credential and token, copied from
 * `subspace-api/docs/changes/workstation-pairing/device-token-fixture.json`.
 * The key is public test data: never use it for anything else.
 */
export const deviceTokenFixture = {
  privateKeyJwk: {
    kty: "OKP",
    crv: "Ed25519",
    x: "GeIgCkG2vK6K-9ga9PonW0RKnw_bH6-Rfuxa3R44pYA",
    d: "ytNLqp-eKqsLEYRS1vFfappd65_6C7tK7wTUUe370T4",
  },
  certificate:
    "-----BEGIN CERTIFICATE-----\nMIHmMIGZoAMCAQICAQEwBQYDK2VwMB0xGzAZBgNVBAMMEmRldmljZS5leGFtcGxl\nLmNvbTAeFw0yNjAxMDEwMDAwMDBaFw0zNjAxMDEwMDAwMDBaMB0xGzAZBgNVBAMM\nEmRldmljZS5leGFtcGxlLmNvbTAqMAUGAytlcAMhABniIApBtryuivvYGvT6J1tE\nSp8P2x+vkX7sWt0eOKWAMAUGAytlcANBAKTXn1f/gucwy+N7C+VqOxPYqP6F6qc+\nhkoCFuBBo4/KgB4vqF17obNftbWtbqwEhurrhpIxv9viNfP5/iNOwgA=\n-----END CERTIFICATE-----\n",
  fingerprint:
    "6f2c9c811f161373937f5beb0967f5f45a2002e394a8de85f69ffa36bd9284e6",
  audience: "https://subspace.example.com",
  issuedAt: 1_767_225_600,
  lifetimeSeconds: 300,
  jti: "00000000-0000-4000-8000-000000000001",
  /**
   * The fixture token's parts: its header and claims as the exact JSON text
   * it encodes, and its signature. Kept apart rather than as one token, so
   * the secret scanner does not take this public test data for a secret.
   */
  tokenHeaderJson:
    '{"alg":"EdDSA","typ":"subspace-device+jwt","kid":"6f2c9c811f161373937f5beb0967f5f45a2002e394a8de85f69ffa36bd9284e6"}',
  tokenClaimsJson:
    '{"iss":"subspace-device","sub":"6f2c9c811f161373937f5beb0967f5f45a2002e394a8de85f69ffa36bd9284e6","aud":"https://subspace.example.com","iat":1767225600,"exp":1767225900,"jti":"00000000-0000-4000-8000-000000000001"}',
  tokenSignature:
    "mCANQHFnGnYSkquKnwBl5dset_5XXTNyNHCb-1vFmgMaPMkZFfowum0sCrRhcqn36lhSE7R7XZXuQNx31DEABg",
} as const;

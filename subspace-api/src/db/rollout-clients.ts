import { isIP, SocketAddress } from "node:net";

export const commitRevision = /^[a-f0-9]{40}$/u;
const digest = /^sha256:[a-f0-9]{64}$/u;
const application = /^subspace-api\/[a-f0-9]{40}$/u;
const maxObservationAge = 60_000;
const observedTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/u;

const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0;

function address(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const family = isIP(value);
  if (!family || value.includes("%")) return null;
  return SocketAddress.parse(family === 6 ? `[${value}]:0` : `${value}:0`)?.address ?? null;
}

const loopback = (ip: string) =>
  ip === "::1" || ip.startsWith("127.") || /^::ffff:(?:127\.|7f[0-9a-f]{2}:)/u.test(ip);

const record = (value: unknown) =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export function rolloutObservation(value: unknown, revision: string, now: number) {
  const row = record(value);
  if (
    !row ||
    !commitRevision.test(revision) ||
    row.revision !== revision ||
    typeof row.digest !== "string" ||
    !digest.test(row.digest) ||
    !nonempty(row.context) ||
    !nonempty(row.namespace) ||
    !nonempty(row.deployment) ||
    !nonempty(row.deploymentUid) ||
    !nonempty(row.replicaSetUid) ||
    !nonempty(row.observedAt) ||
    !observedTime.test(row.observedAt) ||
    !Array.isArray(row.pods) ||
    !row.pods.length
  )
    throw new Error("Missing or mismatched Kubernetes rollout evidence.");
  const elapsed = now - Date.parse(row.observedAt);
  if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > maxObservationAge)
    throw new Error("Kubernetes rollout evidence is stale or has an invalid time.");
  const pods = new Map<string, number>();
  for (const pod of row.pods) {
    const ip = address(record(pod)?.address);
    if (!ip || loopback(ip) || pods.has(ip))
      throw new Error("Invalid API pod addresses in rollout evidence.");
    const started = record(pod)?.startedAt;
    if (
      !nonempty(started) ||
      !observedTime.test(started) ||
      !Number.isFinite(Date.parse(started)) ||
      Date.parse(started) > now
    )
      throw new Error("Invalid API container start time.");
    pods.set(ip, Date.parse(started));
  }
  return {
    revision,
    digest: row.digest,
    observedAt: row.observedAt,
    pods,
    target: {
      context: row.context,
      namespace: row.namespace,
      deployment: row.deployment,
      deploymentUid: row.deploymentUid,
      replicaSetUid: row.replicaSetUid,
    },
  };
}

export function classifyDatabaseClients(
  rows: readonly unknown[],
  revision: string,
  role: string,
  pods: ReadonlyMap<string, number>,
) {
  const clients = rows.map((client) => {
    const row = record(client);
    const ip = address(row?.clientAddress);
    // application_name is self-reported. Do not retain arbitrary text in the evidence.
    const applicationName =
      typeof row?.applicationName === "string" && application.test(row.applicationName)
        ? row.applicationName
        : null;
    const backendStart =
      typeof row?.backendStart === "string" &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u.test(row.backendStart) &&
      Number.isFinite(Date.parse(row.backendStart))
        ? row.backendStart
        : null;
    const reason = !ip
      ? "client address missing or not attributable (including Unix sockets)"
      : loopback(ip)
        ? "loopback client"
        : !backendStart
          ? "backend start not visible"
          : row?.role !== role
            ? "unexpected database role"
            : applicationName !== `subspace-api/${revision}`
              ? "unrecognised application or different revision"
              : !pods.has(ip)
                ? "client address is not a verified API pod"
                : Date.parse(backendStart) < (pods.get(ip) ?? Infinity)
                  ? "database session predates the current API container"
                  : null;
    return { applicationName, clientAddress: ip, backendStart, expected: reason === null, reason };
  });
  return { verified: clients.length > 0 && clients.every((client) => client.expected), clients };
}

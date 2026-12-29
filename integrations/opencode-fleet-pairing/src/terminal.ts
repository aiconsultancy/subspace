import { pairingLink, redeemFleet } from "./pairing";

type Ask = (prompt: string, hidden?: boolean) => Promise<string>;

export async function connect(
  ask: Ask,
  launch: (args: string[], env: { OPENCODE_PASSWORD: string }) => number,
  session: string | undefined,
  redeem = redeemFleet,
) {
  const link = await ask("Paste a fresh Subspace fleet link (hidden): ", true);
  const parsed = pairingLink(link);
  if (!parsed) throw new Error("Copy a fleet pairing link from OpenCode in Subspace.");
  const answer = await ask(
    `If you confirm, the API issues credentials for every ship for up to 30 days.\nPair with ${parsed.origin}? [y/N] `,
  );
  if (!/^y(es)?$/i.test(answer.trim())) return 0;

  const fleet = await redeem(link);
  const choices = fleet.servers.map(({ name, origin }, i) =>
    `${i + 1}. ${name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")} (${origin})`);
  const reference = `Fleet ${parsed.fleetId}, pairing ${fleet.pairingId}`;
  const guidance = "Cancelling or exiting leaves the pairing active. Ask the issuer to revoke it using these IDs.";
  let prompt = `${reference}\n${guidance}\n${choices.join("\n")}\nPress Enter to cancel. Ship number: `;
  while (true) {
    const selection = (await ask(prompt)).trim();
    if (!selection) return 0;
    const server = /^[1-9]\d?$/.test(selection) ? fleet.servers[Number(selection) - 1] : undefined;
    if (Date.parse(fleet.expiresAt) <= Date.now()) throw new Error("Pair again with a fresh link.");
    if (server) {
      const args = ["--server", server.origin];
      if (session) args.push("--session", session);
      return launch(args, { OPENCODE_PASSWORD: server.password });
    }
    prompt = "Choose a listed ship number or press Enter to cancel: ";
  }
}

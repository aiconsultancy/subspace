// The fleets of a person's initiatives, with their IRC servers and channels, from the Subspace API's
// records. subspace_irc.mjs lists these channels and picks a channel's server from them.

export function fold(name) {
  // Match Unicode case folding, including expansions, without the context-sensitive lowercasing of whole words.
  return name.replace(/[^\x00-\x7f]/gu, character => {
    if (character === "ı") return character;
    if (character === "ẞ") return "ss";
    return character.toUpperCase().toLowerCase().replaceAll("ς", "σ");
  }).toLowerCase();
}

function fleetServer(fleet) {
  const host = fleet.irc?.host || fleet.ircHost;
  const port = fleet.irc?.port || fleet.ircPort;
  const tls = Boolean(fleet.irc?.tls ?? fleet.ircTls);
  return host && port ? { host, port, tls } : null;
}

// Where the record names no channel, the installer's standard name stands in, as in the web and desktop
// apps: #<slug>-starbase, #<slug>-command and #<nick> for each active captain of a ship.
function fleetChannels(fleet, own) {
  const { slug, agents = [], ships = [] } = fleet;
  const admiral = agents.find(agent => agent.rank === "rearAdmiral" && agent.ircNick);
  const who = admiral ? `the rear admiral, ${admiral.ircNick},` : "the rear admiral";
  const standard = [
    { name: fleet.starbaseChannel || (slug && `#${slug}-starbase`),
      about: `Starbase: people and ${who} who answers every message` },
    { name: fleet.commandChannel || (slug && `#${slug}-command`),
      about: "Fleet command: officers coordinate; an officer answers only when named" },
    ...ships.flatMap(ship => {
      const captains = agents.filter(agent => agent.rank === "captain" && agent.shipId === ship.id && agent.ircNick);
      const names = captains.map(agent => `captain ${agent.ircNick}${agent.available === false ? " (inactive)" : ""}`);
      const channels = ship.channel ? [ship.channel]
        : captains.filter(agent => agent.available !== false).map(agent => `#${agent.ircNick}`);
      const about = `Ship ${ship.name}: ${names.join(", ") || "its captain"} answers every message`;
      return channels.map(name => ({ name, about }));
    }),
  ].filter(({ name }) => name);
  const known = new Set(standard.map(({ name }) => fold(name)));
  const others = own.filter((name, index) => !known.has(fold(name))
    && own.findIndex(other => fold(other) === fold(name)) === index);
  return [...standard, ...others.map(name => ({ name, about: "initiative channel: agents answer only when named" }))];
}

// Each fleet of the initiatives once, as { fleet, server, channels }. An initiative embeds only its own first
// fleet; readFleet(id) reads the others and those it inherits. Its own channels belong to the embedded fleet
// alone, so those of an initiative that only inherits its fleets belong to none.
export async function initiativeFleets(initiatives, readFleet, reference) {
  const embedded = new Map(initiatives.flatMap(({ fleet }) => fleet ? [[fleet.id, fleet]] : []));
  // An older API sends no effectiveFleetIds.
  const ids = new Set(initiatives.flatMap(({ fleet, effectiveFleetIds }) =>
    effectiveFleetIds ?? (fleet ? [fleet.id] : [])));
  const entryFor = fleet => {
    const own = initiatives.filter(initiative => initiative.fleet?.id === fleet.id)
      .flatMap(({ channels }) => channels?.match(/#[^\s,]+/g) ?? []);
    return { fleet, server: fleetServer(fleet), channels: fleetChannels(fleet, own) };
  };
  if (!reference) {
    return Promise.all(Array.from(ids, async id => entryFor(embedded.get(id) ?? await readFleet(id))));
  }

  // The API accepts a fleet slug as well as an ID. Check the returned ID against the effective fleets.
  const key = fold(reference);
  const id = [...ids].find(id => fold(id) === key);
  const listed = id ? embedded.get(id) : [...embedded.values()]
    .find(fleet => ids.has(fleet.id) && fold(fleet.slug ?? "") === key);
  const fleet = listed ?? await readFleet(id ?? key, { allowMissing: !id });
  return fleet && ids.has(fleet.id) ? [entryFor(fleet)] : [];
}

// The distinct servers that may carry the channel: those of the fleets that list it, else of every fleet.
export function serversFor(entries, channel) {
  const carrying = entries.filter(({ channels }) => channels.some(({ name }) => fold(name) === fold(channel)));
  const servers = (carrying.length ? carrying : entries).flatMap(({ server }) => server ?? []);
  return [...new Map(servers.map(server =>
    [JSON.stringify([fold(server.host), server.port, server.tls]), server])).values()];
}

import { describe, expect, it } from "vitest";

import { trackerStates } from "@/test/dataset.ts";

import { fixtureChannels } from "./channels.ts";
import { sampleChat } from "./chat.ts";
import { decisions } from "./decisions.ts";
import { fleets } from "./fleets.ts";
import { issueSeeds } from "./issues.ts";
import { people, personOf } from "./people.ts";
import { projects } from "./projects.ts";

const ships = fleets.flatMap((fleet) =>
  fleet.ships.map(({ id, name, channel }) => ({
    id,
    name,
    channel,
    captain: fleet.agents.find(({ shipId }) => shipId === id),
  })),
);

const messagesIn = (channel: string | null | undefined) =>
  sampleChat.find((sample) => sample.channel === channel)?.messages ?? [];

const record =
  /\b(?:(?:MOB|PLAT|WEB)-(?:DOC-)?\d+|D-\d{5}-(?:MOB|PLAT|WEB))\b/u;

/** Everything said in chat and in the statuses, and when. */
const said = [
  ...sampleChat.flatMap(({ messages }) => messages),
  ...fixtureChannels.flatMap(({ briefings }) =>
    briefings.map(({ updatedAt, headline, body, nextStep }) => ({
      at: updatedAt,
      text: `${headline} ${body} ${nextStep}`,
    })),
  ),
];

/** The records that a text names before they were created. */
const namedEarly = (
  { at, text }: { readonly at: string; readonly text: string },
  created: ReadonlyMap<string, string>,
) =>
  [...text.matchAll(new RegExp(record, "gu"))]
    .map(([key]) => key)
    .filter((key) => (created.get(key) ?? "") > at)
    .map((key) => `${key} at ${at}`);

/** The trackers that a text says are completed. */
const completedIn = (text = "") =>
  [...text.matchAll(/\beverything on (?<key>[A-Z]+-\d+)/giu)].map(
    ({ groups }) => groups?.["key"],
  );

describe("the sample channels", () => {
  it("all have messages", () => {
    const channels = fleets.flatMap((fleet) => [
      fleet.starbaseChannel,
      fleet.commandChannel,
      ...fleet.ships.map(({ channel }) => channel),
    ]);

    expect(
      channels.filter((channel) => messagesIn(channel).length === 0),
    ).toStrictEqual([]);
    expect(sampleChat).toHaveLength(channels.length);
  });

  it.each(ships)(
    "give $name a status and messages by its captain, with links to the work",
    ({ id, channel, captain }) => {
      const status = fixtureChannels.find(({ shipId }) => shipId === id);

      const said = messagesIn(channel).filter(
        ({ nick }) => nick === captain?.ircNick,
      );

      expect(status?.briefings[0]?.author).toBe(captain?.name);
      expect(
        `${status?.briefings[0]?.headline} ${status?.briefings[0]?.body}`,
      ).toMatch(record);
      expect(said.filter(({ text }) => record.test(text))).not.toHaveLength(0);
    },
  );

  it("name an issue, a decision, a document, a pull request and a project update", () => {
    const text = sampleChat
      .flatMap(({ messages }) => messages.map((message) => message.text))
      .join("\n");

    for (const pattern of [
      /\bWEB-\d+/u,
      /\bD-\d{5}-WEB\b/u,
      /\bWEB-DOC-\d+/u,
      /\bmarsh\/portal#\d+/u,
    ])
      expect(text).toMatch(pattern);

    const linked = [...text.matchAll(/\/projects\/(?<key>\w+)/gu)].map(
      ({ groups }) => groups?.["key"],
    );

    expect(linked).not.toHaveLength(0);
    expect(projects.map(({ key }) => key)).toStrictEqual(
      expect.arrayContaining(linked),
    );
  });

  it("name an issue or a decision only once it exists", () => {
    const created = new Map([
      ...issueSeeds.map((issue) => [issue.key, issue.created] as const),
      ...decisions.map(
        ({ identifier, createdAt }) => [identifier, createdAt] as const,
      ),
    ]);

    expect(said.flatMap((words) => namedEarly(words, created))).toStrictEqual(
      [],
    );
  });

  it("have Anvil's captain say, in chat and in the status, that a tracker is completed", () => {
    const anvil = ships.find(({ name }) => name === "Anvil");

    const status = fixtureChannels.find(({ shipId }) => shipId === anvil?.id);

    const message = messagesIn(anvil?.channel).findLast(
      ({ text }) => completedIn(text).length > 0,
    );

    expect(message?.nick).toBe(anvil?.captain?.ircNick);
    expect(completedIn(message?.text)).toStrictEqual(["WEB-28"]);
    expect(completedIn(status?.briefings[0]?.body)).toStrictEqual(["WEB-28"]);
  });

  it("say that a tracker is completed only when it is", () => {
    const completed = said.flatMap(({ text }) => completedIn(text));

    expect(completed).not.toHaveLength(0);

    for (const key of new Set(completed)) {
      expect(issueSeeds.find((issue) => issue.key === key)).toMatchObject({
        type: "tracker",
        state: "done",
      });
      expect(issueSeeds.some(({ parent }) => parent === key)).toBe(true);
      expect(trackerStates(String(key))).toStrictEqual(["done"]);
    }
  });
});

describe("the officers who are sample people", () => {
  const officers = fleets.flatMap(({ name, agents }) =>
    agents.map(({ userId, rank }) => ({ userId, rank, fleet: name })),
  );

  it.each(
    Object.values(people).flatMap((person) =>
      officers
        .filter(({ userId }) => userId === person.id)
        .map(({ rank, fleet }) => ({
          name: person.displayName,
          person,
          rank,
          fleet,
        })),
    ),
  )("show $name as $rank of the $fleet", ({ person, rank, fleet }) => {
    expect(personOf(person).agent).toMatchObject({ rank, fleet });
  });
});

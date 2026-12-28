import { progressTag, reactTag, replyTag } from "@/lib/irc/read-line.ts";

import { chatReader, sampleChat } from "./fixtures/chat.ts";

import type { SampleChannel, SampleMessage } from "./fixtures/chat-seeds.ts";
import type { FakeIrcServer } from "./irc-server.ts";

/** Says a message, with the reactions to it and the progress on it; returns its ID. */
function sayMessage(
  server: FakeIrcServer,
  channel: string,
  {
    nick,
    at,
    command = "PRIVMSG",
    text,
    reactions = [],
    progress,
  }: SampleMessage,
  answers: string | undefined,
) {
  const said = { channel, nick, text, time: Date.parse(at) };

  const id = server.say({
    ...said,
    command,
    tags: answers === undefined ? {} : { [replyTag]: answers },
  });

  for (const [who, reaction] of reactions)
    server.say({
      ...said,
      command: "TAGMSG",
      nick: who,
      text: "",
      tags: { [replyTag]: id, [reactTag]: reaction },
    });

  for (const [stage, time] of progress?.stages ?? [])
    server.say({
      channel,
      command: "NOTICE",
      nick: progress?.nick ?? "",
      text: stage,
      tags: { [replyTag]: id, [progressTag]: stage },
      time: Date.parse(time),
    });

  return id;
}

/** Signs the reader in for a moment: only a person's own connection says how far they read. */
function markRead(
  server: FakeIrcServer,
  { channel, readUntil }: SampleChannel,
) {
  const { receive, close } = server.connect(() => {
    // Nobody reads the answers.
  });

  const password = server.issuePassword(chatReader);

  receive("AUTHENTICATE PLAIN");
  receive(`AUTHENTICATE ${btoa(`\0${chatReader}\0${password}`)}`);
  receive(`MARKREAD ${channel} timestamp=${new Date(readUntil).toISOString()}`);
  close();
}

/** Puts the sample chat of these channels on their fleet's server. */
export function fillSampleChat(
  server: FakeIrcServer,
  channels: readonly string[],
) {
  for (const sample of sampleChat) {
    if (!channels.includes(sample.channel)) continue;

    const ids = new Map<string, string>();

    for (const message of sample.messages) {
      const { key, answers = "" } = message;
      const id = sayMessage(server, sample.channel, message, ids.get(answers));

      if (key !== undefined) ids.set(key, id);
    }

    markRead(server, sample);
  }
}

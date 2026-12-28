import type { ChatClient } from "@/lib/irc/chat-client.ts";
import type { ChannelView } from "@/lib/irc/channel-log.ts";
import type { Channel, FleetChannels } from "@/pages/channels/channels.ts";

/** An open channel: what every part of its messages works with. */
export interface Conversation {
  readonly fleet: FleetChannels;
  readonly channel: Channel;
  readonly chat: ChatClient;
  readonly view: ChannelView;
}

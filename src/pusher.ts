import { createHmac } from "node:crypto";

import { isValidRef } from "./engine";

export type PusherAuthInput = {
  /** The app key (public). */
  key: string;
  /** The app secret. Server side only; never send it to a browser. */
  secret: string;
  socketId: string;
  channel: string;
  /** Presence channels only: the exact JSON string that is signed and returned. */
  channelData?: string;
};

export type PusherAuth = { auth: string; channel_data?: string };

const SOCKET_ID = /^\d+\.\d+$/;
const CHANNEL = /^[A-Za-z0-9_=@,.;-]{1,164}$/;
const PARTICIPANT = "private-cowork.participant.";

/**
 * The protocol's channel characters, and for a participant's own channel any ref: refs
 * are the host's strings (`user:1`). That is safe there and only there. A socket id has no
 * colon, no member data is signed with it, and no other channel starts with that prefix.
 */
const isChannel = (name: string, withData: boolean): boolean =>
  name.startsWith(PARTICIPANT) && !withData ? isValidRef(name.slice(PARTICIPANT.length)) : CHANNEL.test(name);

/**
 * Sign a private or presence channel subscription the way the Pusher protocol
 * (and so Reverb and Laravel Echo) expects: HMAC-SHA256 of
 * `socket_id:channel[:channel_data]`, hex, prefixed with the key. A malformed
 * socket id or channel throws rather than being signed, because a colon in the
 * wrong place would let a caller choose what the signature covers.
 */
export function signPusherAuth(input: PusherAuthInput): PusherAuth {
  if (!SOCKET_ID.test(input.socketId)) throw new TypeError("Invalid socket id.");
  if (!isChannel(input.channel, input.channelData !== undefined)) throw new TypeError("Invalid channel name.");
  if (!input.key || !input.secret) throw new TypeError("A key and a secret are required.");
  const subject = input.channelData === undefined ? `${input.socketId}:${input.channel}` : `${input.socketId}:${input.channel}:${input.channelData}`;
  const signature = createHmac("sha256", input.secret).update(subject).digest("hex");
  return input.channelData === undefined
    ? { auth: `${input.key}:${signature}` }
    : { auth: `${input.key}:${signature}`, channel_data: input.channelData };
}

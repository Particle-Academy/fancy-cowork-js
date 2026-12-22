import { createHmac } from "node:crypto";

import { isValidRef } from "./engine";
import type { Ref } from "./types";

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
const PARTICIPANT_PREFIX = "private-cowork.participant.";
/** A participant's own channel holds a whole ref, so it may be longer than hosted Pusher takes. */
const PARTICIPANT = /^private-cowork\.participant\.[A-Za-z0-9_=@,.;-]+$/;

/**
 * The private channel of one participant, where the server says a requested session went
 * live. Letters, digits and `_@,.;-` stand as they are; every other character of the ref
 * is `=` and two hex digits per UTF-8 byte, so `user:1` is `user=3A1`. Two refs never share
 * a name, and a name never holds a colon.
 */
export function participantChannel(ref: Ref): string {
  if (!isValidRef(ref) || /\p{Cs}/u.test(ref)) throw new TypeError("Invalid ref.");
  const plain = (byte: number) => /[A-Za-z0-9_@,.;-]/.test(String.fromCharCode(byte));
  const name = Array.from(Buffer.from(ref, "utf8"), (byte) =>
    plain(byte) ? String.fromCharCode(byte) : `=${byte.toString(16).toUpperCase().padStart(2, "0")}`,
  );
  return PARTICIPANT_PREFIX + name.join("");
}

/**
 * Sign a private or presence channel subscription the way the Pusher protocol
 * (and so Reverb and Laravel Echo) expects: HMAC-SHA256 of
 * `socket_id:channel[:channel_data]`, hex, prefixed with the key. A malformed
 * socket id or channel throws rather than being signed. A colon separates the signed
 * parts, and a client may send `channel_data` for a private channel too, so a channel
 * name with a colon would let it choose what the signature covers.
 */
export function signPusherAuth(input: PusherAuthInput): PusherAuth {
  if (!SOCKET_ID.test(input.socketId)) throw new TypeError("Invalid socket id.");
  if (!CHANNEL.test(input.channel) && !PARTICIPANT.test(input.channel)) throw new TypeError("Invalid channel name.");
  if (!input.key || !input.secret) throw new TypeError("A key and a secret are required.");
  const subject = input.channelData === undefined ? `${input.socketId}:${input.channel}` : `${input.socketId}:${input.channel}:${input.channelData}`;
  const signature = createHmac("sha256", input.secret).update(subject).digest("hex");
  return input.channelData === undefined
    ? { auth: `${input.key}:${signature}` }
    : { auth: `${input.key}:${signature}`, channel_data: input.channelData };
}

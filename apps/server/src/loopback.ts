import type { IncomingMessage } from "node:http";

const LOOPBACK_PEER_ADDRESSES = new Set([
  "127.0.0.1",
  "::1",
  "::ffff:127.0.0.1",
]);

export function isLoopbackRequest(request: IncomingMessage): boolean {
  const address = request.socket.remoteAddress;
  return address !== undefined && LOOPBACK_PEER_ADDRESSES.has(address);
}

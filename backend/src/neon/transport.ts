import { checkServerIdentity, TLSSocket } from "node:tls";
import type { PoolClient } from "pg";

/** Verify the exact checkout's client-to-Neon-proxy transport, never a SQL flag or another connection. */
export function validateNeonTransport(host: string, client: PoolClient, expected?: TLSSocket): TLSSocket {
  const socket = client.connection?.stream;
  if (!(socket instanceof TLSSocket) || (expected !== undefined && socket !== expected) ||
    socket.destroyed || socket.encrypted !== true || socket.authorized !== true || socket.authorizationError ||
    !["TLSv1.2", "TLSv1.3"].includes(socket.getProtocol() ?? "") ||
    checkServerIdentity(host, socket.getPeerCertificate()) !== undefined) {
    throw new Error("neon-transport-unavailable");
  }
  return socket;
}

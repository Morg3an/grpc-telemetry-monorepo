/**
 * Loaded before every test file (see the "test" script). Tests must never
 * reach the internet: fetch always throws, and sockets may only connect to
 * loopback (for the optional local PostgreSQL integration tests).
 */
import net from 'node:net';

globalThis.fetch = (async (input: unknown) => {
  throw new Error(`Network access is disabled in tests (fetch ${String(input)})`);
}) as typeof fetch;

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', undefined, '']);
const originalConnect = net.Socket.prototype.connect;

net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
  const first = args[0];
  const opts = Array.isArray(first) ? first[0] : first;
  const host =
    typeof opts === 'object' && opts !== null
      ? opts.path
        ? 'localhost' // unix socket
        : opts.host
      : typeof args[1] === 'string'
        ? args[1]
        : undefined;
  if (!LOOPBACK.has(host)) {
    throw new Error(`Network access is disabled in tests (connect ${host})`);
  }
  return (originalConnect as any).apply(this, args);
} as typeof net.Socket.prototype.connect;

// Imported first by every test file, and preloaded into every server the tests
// start. Nothing in the suite may read a real .env or touch a real printer, so
// this:
//  1. skips loading the developer's .env,
//  2. clears any printer settings exported in the shell (unless a test passed
//     them to the server it started, which it marks with BAMBU_TEST_CHILD),
//  3. blocks every network connection that doesn't stay on this computer.
import net from "node:net";

if (!process.env.BAMBU_TEST_CHILD) {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("BAMBU_")) delete process.env[key];
  }
}
process.env.BAMBU_MCP_SKIP_DOTENV = "1";

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || (net.isIPv4(host) && host.startsWith("127."));
}

/** The host a connect() call is for, or null for a local pipe or socket file. */
function targetHost(args: unknown[]): string | null {
  // Node's own callers pass one array that holds the real arguments.
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  if (typeof first === "object" && first !== null) {
    const options = first as { path?: string; host?: string };
    // tls.connect passes `path: undefined` or null for ordinary connections.
    if (options.path) return null;
    return options.host ?? "localhost";
  }
  if (typeof first === "string" && !/^\d+$/.test(first)) return null;
  return typeof second === "string" ? second : "localhost";
}

// net.connect, tls.connect, http, https and fetch all end up in this method.
const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  const host = targetHost(args);
  if (host !== null && !isLoopback(host)) {
    throw new Error(`Network access is disabled in tests (${host})`);
  }
  return Reflect.apply(realConnect, this, args);
} as typeof realConnect;

import fs from "node:fs";
import type net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { Aedes } from "aedes";
import type { PrinterConfig } from "../../src/config.js";
import type { ConnectionOptions } from "../../src/connection.js";
import { createAuthority, type TestAuthority } from "./certificates.js";

export const SERIAL = "FAKESERIAL0001";
export const ACCESS_CODE = "90817263";

export function fixture(name: "h2d" | "h2d-external-spool"): any {
  const file = path.join(import.meta.dirname, "..", "fixtures", `${name}.json`);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export interface FakePrinterOptions {
  /** Signs the printer's certificate. Default: a new one, trusted by `options`. */
  authority?: TestAuthority;
  commonName?: string;
  expired?: boolean;
  /** What the printer answers to a request for its full status. Null: nothing. */
  status?: object | null;
  version?: object | null;
  /** How many requests for the full status to ignore first. */
  ignoreRequests?: number;
}

export interface FakePrinter {
  port: number;
  ca: string;
  /** Connection options that trust this printer. */
  options: ConnectionOptions;
  /** Everything clients asked the printer, in order. */
  requests: { topic: string; body: any }[];
  /** User names and passwords that reached the printer. */
  logins: { username: string | undefined; password: string | undefined }[];
  /** Clients that said goodbye properly, instead of just dropping the line. */
  goodbyes: number;
  clientCount(): number;
  connectionsSeen: number;
  sendReport(body: object | string): Promise<void>;
  dropClients(): void;
  setStatus(status: object | null): void;
  close(): Promise<void>;
}

/** A stand-in for an H2D that exists only on this computer, inside the tests. */
export async function startFakePrinter(options: FakePrinterOptions = {}): Promise<FakePrinter> {
  const sample = fixture("h2d");
  let ignoreRequests = options.ignoreRequests ?? 0;
  let status = options.status === undefined ? sample.pushall : options.status;
  const version = options.version === undefined ? sample.get_version : options.version;

  const authority = options.authority ?? (await createAuthority("Test Printer CA"));
  const { cert, key } = await authority.issue(options.commonName ?? SERIAL, {
    expired: options.expired ?? false,
  });

  const broker = await Aedes.createBroker();
  const sockets = new Set<net.Socket>();
  const server = tls.createServer({ cert, key }, (socket) => {
    broker.handle(socket);
  });
  server.on("tlsClientError", () => {});
  server.on("connection", (socket: net.Socket) => {
    printer.connectionsSeen += 1;
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  });

  const sendReport = (body: object | string) =>
    new Promise<void>((resolve, reject) => {
      const payload = Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      broker.publish(
        {
          cmd: "publish",
          topic: `device/${SERIAL}/report`,
          payload,
          qos: 0,
          retain: false,
          dup: false,
        },
        (error) => (error ? reject(error) : resolve()),
      );
    });

  broker.authenticate = (_client, username, password, done) => {
    printer.logins.push({ username, password: password?.toString() });
    if (username === "bblp" && password?.toString() === ACCESS_CODE) return done(null, true);
    done(Object.assign(new Error("bad login"), { returnCode: 5 }) as any, false);
  };
  broker.on("publish", (packet, client) => {
    if (!client) return;
    const body = JSON.parse(packet.payload.toString());
    printer.requests.push({ topic: packet.topic, body });
    if (body.pushing?.command === "pushall") {
      if (ignoreRequests > 0) ignoreRequests -= 1;
      else if (status) void sendReport(status);
    }
    if (body.info?.command === "get_version" && version) void sendReport(version);
  });
  broker.on("client", (client) => {
    const parser = (client as any)._parser;
    parser?.on("packet", (packet: { cmd: string }) => {
      if (packet.cmd === "disconnect") printer.goodbyes += 1;
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;

  const printer: FakePrinter = {
    port,
    ca: authority.pem,
    options: { port, ca: [authority.pem] },
    requests: [],
    logins: [],
    goodbyes: 0,
    connectionsSeen: 0,
    clientCount: () => sockets.size,
    sendReport,
    dropClients: () => {
      for (const socket of sockets) socket.destroy();
    },
    setStatus: (next) => {
      status = next;
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => broker.close(() => resolve()));
    },
  };
  return printer;
}

export function testConfig(overrides: Partial<PrinterConfig> = {}): PrinterConfig {
  return {
    host: "127.0.0.1",
    serial: SERIAL,
    accessCode: ACCESS_CODE,
    timeoutMs: 5_000,
    skipTlsVerify: false,
    ...overrides,
  };
}

export async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A port on this computer that nothing listens on. */
export async function unusedPort(): Promise<number> {
  const { createServer } = await import("node:net");
  return new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

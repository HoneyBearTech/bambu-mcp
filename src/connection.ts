// First: it switches off the MQTT library's debug log, which would show the access code.
import "./env.js";
import { randomBytes } from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import { MqttClient } from "mqtt";
import { BAMBU_CA_CERTIFICATES } from "./bambuCa.js";
import type { PrinterConfig } from "./config.js";
import { errorMessage, log } from "./log.js";
import { isObject, mergeReport, type JsonObject } from "./merge.js";

/** A problem worded for the person using the tool. Never holds the address, serial or access code. */
export class PrinterError extends Error {}

export interface ConnectionOptions {
  port?: number;
  /** The certificate authorities to trust. Only the tests replace Bambu's own. */
  ca?: readonly string[];
}

export interface PrinterSnapshot {
  /** The printer's `print` report, merged from every update so far. */
  print: JsonObject;
  /** The `info` reply with the firmware modules, once the printer has sent it. */
  info: JsonObject | undefined;
  /** False when the printer sent only updates, never the full status we asked for. */
  complete: boolean;
  updatedAt: Date;
}

const MQTT_TLS_PORT = 8883;
const KEEPALIVE_SECONDS = 20;
/** Ask for the full status again when the last one is older than this, to catch anything updates left out. */
const FULL_STATUS_MAX_AGE_MS = 5 * 60_000;
const VERSION_WAIT_MS = 2_000;
const CLOSE_TIMEOUT_MS = 1_000;

/** Fields a full status has and a small update practically never has together. */
const FULL_STATUS_FIELDS = ["gcode_state", "mc_percent", "spd_lvl", "ams", "device"];

const UNREACHABLE =
  "The printer can't be reached. Check that it is switched on, on the same network as this " +
  "computer, and that BAMBU_HOST is its current address.";

const WRONG_CERTIFICATE_CODES =
  /^(CERT_|SELF_SIGNED|DEPTH_ZERO|UNABLE_TO|INVALID_CA|INVALID_PURPOSE|PATH_LENGTH|HOSTNAME_MISMATCH|ERR_TLS_CERT)/;

/**
 * The printer is reached by its address, but its certificate names its serial
 * number, so the usual host name check can't work. This one replaces it.
 */
export function checkPrinterIdentity(
  serial: string,
  certificate: Pick<tls.PeerCertificate, "subject">,
): Error | undefined {
  // `CN` is an array when a certificate has several: that never equals the serial.
  const name: unknown = certificate.subject?.CN;
  if (typeof name === "string" && name === serial) return undefined;
  return new PrinterError(
    "Refused to connect: the device at this address has a certificate for a different serial " +
      "number. Check BAMBU_SERIAL and BAMBU_HOST. The access code was not sent.",
  );
}

function describeConnectError(error: unknown): PrinterError {
  if (error instanceof PrinterError) return error;
  const code = isObject(error) || error instanceof Error ? (error as { code?: unknown }).code : "";
  if (typeof code === "string" && WRONG_CERTIFICATE_CODES.test(code)) {
    return new PrinterError(
      `Refused to connect: the device's certificate is not a valid Bambu Lab printer certificate (${code}). ` +
        "The access code was not sent.",
    );
  }
  return new PrinterError(
    typeof code === "string" && code ? `${UNREACHABLE} (${code})` : UNREACHABLE,
  );
}

function describeMqttError(error: unknown): PrinterError {
  const code = (error as { code?: unknown } | null)?.code;
  // MQTT 3.1.1 refusals: 4 = bad user name or password, 5 = not authorized.
  if (code === 4 || code === 5) {
    return new PrinterError(
      "The printer refused the access code. Check BAMBU_ACCESS_CODE against the code on the " +
        "printer's screen; it changes when it is refreshed there.",
    );
  }
  return new PrinterError(`The connection to the printer failed: ${errorMessage(error)}`);
}

/**
 * One read-only connection to the printer, opened on first use. When it drops,
 * the next use opens a new one; there are no retries in the background, so a
 * printer that is switched off isn't bothered and no connection slot is held.
 */
export class PrinterConnection {
  readonly #config: PrinterConfig;
  readonly #port: number;
  readonly #ca: readonly string[];
  #opening: Promise<void> | undefined;
  #socket: tls.TLSSocket | undefined;
  #client: MqttClient | undefined;
  #closed = false;
  #print: JsonObject | undefined;
  #info: JsonObject | undefined;
  #complete = false;
  #awaitingFullStatus = false;
  #askedAt = 0;
  #updatedAt = new Date(0);
  readonly #waiters = new Set<() => void>();

  constructor(config: PrinterConfig, options: ConnectionOptions = {}) {
    this.#config = config;
    this.#port = options.port ?? MQTT_TLS_PORT;
    this.#ca = options.ca ?? BAMBU_CA_CERTIFICATES;
  }

  /** The latest status, connecting first if needed. Fails with a PrinterError within the time limit. */
  async getSnapshot(options: { waitForInfo?: boolean } = {}): Promise<PrinterSnapshot> {
    const deadline = Date.now() + this.#config.timeoutMs;
    await this.#ensureOpen();
    if (Date.now() - this.#askedAt > FULL_STATUS_MAX_AGE_MS) this.#askForFullStatus();

    const answered = await this.#waitUntil(() => this.#complete, deadline);
    if (!this.#print || (!answered && !("gcode_state" in this.#print))) {
      throw new PrinterError(
        this.#client
          ? "The printer can't be reached: it accepted the connection but sent no status in time. " +
              "Check BAMBU_SERIAL, and try again."
          : "The printer closed the connection before sending its status. It accepts only a few " +
              "connections at once: close another program that is connected to it, and try again.",
      );
    }
    if (options.waitForInfo) {
      await this.#waitUntil(
        () => this.#info !== undefined,
        Math.min(deadline, Date.now() + VERSION_WAIT_MS),
      );
    }
    return {
      print: this.#print,
      info: this.#info,
      complete: this.#complete,
      updatedAt: this.#updatedAt,
    };
  }

  /** Says goodbye to the printer, which frees its connection slot, and stays closed. */
  async close(): Promise<void> {
    this.#closed = true;
    const client = this.#client;
    if (client) {
      await Promise.race([
        client.endAsync().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, CLOSE_TIMEOUT_MS).unref()),
      ]);
    }
    this.#drop();
  }

  #ensureOpen(): Promise<void> {
    if (this.#closed) return Promise.reject(new PrinterError("The connection is closed."));
    if (this.#client?.connected) return Promise.resolve();
    // Calls that arrive together share one attempt.
    this.#opening ??= this.#open().finally(() => {
      this.#opening = undefined;
    });
    return this.#opening;
  }

  async #open(): Promise<void> {
    this.#drop();
    const deadline = Date.now() + this.#config.timeoutMs;
    try {
      const socket = await this.#openTls(deadline);
      if (this.#closed) throw new PrinterError("The connection is closed.");
      await this.#openMqtt(socket, deadline);
    } catch (error) {
      this.#drop();
      throw error;
    }
    this.#askForFullStatus();
    this.#publish({ info: { sequence_id: "0", command: "get_version" } });
  }

  /**
   * Finishes the encrypted handshake and the certificate check before any MQTT
   * exists, so the access code can't be sent to the wrong device.
   */
  #openTls(deadline: number): Promise<tls.TLSSocket> {
    const { host, serial, skipTlsVerify } = this.#config;
    return new Promise((resolve, reject) => {
      const socket = tls.connect({
        host,
        port: this.#port,
        ca: [...this.#ca],
        rejectUnauthorized: !skipTlsVerify,
        checkServerIdentity: (_host, certificate) => checkPrinterIdentity(serial, certificate),
        minVersion: "TLSv1.2",
        // Some Bambu firmware never answers a TLS 1.3 greeting and leaves the connection hanging.
        maxVersion: "TLSv1.2",
        ...(net.isIP(host) === 0 ? { servername: host } : {}),
      });
      this.#socket = socket;
      const timer = setTimeout(
        () => socket.destroy(new PrinterError(UNREACHABLE)),
        Math.max(0, deadline - Date.now()),
      );
      let failure: unknown;
      socket.on("error", (error) => {
        failure ??= error;
      });
      socket.once("close", () => {
        clearTimeout(timer);
        reject(describeConnectError(failure));
      });
      socket.once("secureConnect", () => {
        clearTimeout(timer);
        if (!skipTlsVerify && !socket.authorized) {
          socket.destroy(new PrinterError("Refused to connect: the certificate check failed."));
          return;
        }
        resolve(socket);
      });
    });
  }

  #openMqtt(socket: tls.TLSSocket, deadline: number): Promise<void> {
    const { accessCode, serial } = this.#config;
    const remainingMs = Math.max(1, deadline - Date.now());
    const client = new MqttClient(() => socket, {
      protocolId: "MQTT",
      protocolVersion: 4,
      clientId: `bambu-mcp-${randomBytes(6).toString("hex")}`,
      clean: true,
      username: "bblp",
      password: accessCode,
      keepalive: KEEPALIVE_SECONDS,
      connectTimeout: remainingMs,
      reconnectPeriod: 0,
      resubscribe: false,
    });
    this.#client = client;
    client.on("message", (_topic, payload) => {
      if (this.#client === client) this.#receive(payload);
    });

    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (error: PrinterError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      };
      const timer = setTimeout(() => fail(new PrinterError(UNREACHABLE)), remainingMs);
      client.on("error", (error) => {
        if (settled) log(`Printer connection problem: ${errorMessage(error)}`);
        fail(describeMqttError(error));
      });
      client.on("close", () => {
        fail(
          new PrinterError(
            "The printer closed the connection. Either the access code is wrong, or too many " +
              "programs are connected to the printer at once.",
          ),
        );
        if (this.#client === client) this.#drop();
      });
      client.once("connect", () => {
        client.subscribe(`device/${serial}/report`, { qos: 0 }, (error) => {
          if (error) return fail(describeMqttError(error));
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        });
      });
    });
  }

  #askForFullStatus(): void {
    this.#awaitingFullStatus = true;
    this.#askedAt = Date.now();
    this.#publish({ pushing: { sequence_id: "0", command: "pushall" } });
  }

  // Private, and called with exactly two payloads (both above): "send me your
  // status" and "send me your version". Nothing here can change the printer.
  #publish(
    request:
      | { pushing: { sequence_id: string; command: "pushall" } }
      | { info: { sequence_id: string; command: "get_version" } },
  ): void {
    this.#client?.publish(
      `device/${this.#config.serial}/request`,
      JSON.stringify(request),
      { qos: 0 },
      (error) => {
        if (error) log(`Could not ask the printer for its status: ${errorMessage(error)}`);
      },
    );
  }

  #receive(payload: Buffer): void {
    let message: unknown;
    try {
      message = JSON.parse(payload.toString("utf8"));
    } catch {
      log("Ignored a message from the printer that isn't valid JSON.");
      return;
    }
    if (!isObject(message)) return;
    const { print, info } = message;
    if (isObject(info) && info.command === "get_version" && Array.isArray(info.module)) {
      this.#info = info;
    }
    // Other commands are answers to other programs' requests, not status.
    if (isObject(print) && (print.command === undefined || print.command === "push_status")) {
      const isFull = FULL_STATUS_FIELDS.every((field) => field in print);
      if (isFull && this.#awaitingFullStatus) {
        // A fresh start, so units that were unplugged since don't linger.
        this.#print = mergeReport({}, print);
        this.#awaitingFullStatus = false;
        this.#complete = true;
      } else {
        this.#print = mergeReport(this.#print ?? {}, print);
      }
      this.#updatedAt = new Date();
    }
    this.#wake();
  }

  /** Forgets the connection and the status that came with it. */
  #drop(): void {
    const client = this.#client;
    const socket = this.#socket;
    this.#client = undefined;
    this.#socket = undefined;
    this.#print = undefined;
    this.#info = undefined;
    this.#complete = false;
    this.#awaitingFullStatus = false;
    client?.end(true);
    socket?.destroy();
    this.#wake();
  }

  #wake(): void {
    for (const waiter of [...this.#waiters]) waiter();
  }

  /** True once `done` holds; false when time runs out or the connection drops first. */
  #waitUntil(done: () => boolean, deadline: number): Promise<boolean> {
    return new Promise((resolve) => {
      const finish = (result: boolean) => {
        clearTimeout(timer);
        this.#waiters.delete(check);
        resolve(result);
      };
      const check = () => {
        if (done()) finish(true);
        else if (!this.#client) finish(false);
      };
      const timer = setTimeout(() => finish(done()), Math.max(0, deadline - Date.now()));
      this.#waiters.add(check);
      check();
    });
  }
}

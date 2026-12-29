// First: it switches off the MQTT library's debug log, which would show the access code.
import "./env.js";
import { randomBytes } from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import { MqttClient } from "mqtt";
import { BAMBU_CA_CERTIFICATES } from "./bambuCa.js";
import type { PrinterConfig } from "./config.js";
import { errorMessage, log } from "./log.js";
import { isObject, type JsonObject, parseJson } from "./json.js";
import { INFO_FIELDS } from "./fields.js";
import { mergeReport, pick } from "./merge.js";
import { captureRawErrors, noteUnreadNames, type RawErrors } from "./rawErrors.js";
import {
  hasStatus,
  isAmsPartial,
  isComplete,
  missingSections,
  noteUnreadErrors,
  type Section,
} from "./sections.js";

/**
 * A problem worded for the person using the tool. Never holds the address, serial
 * or access code. With a `cause`, it quotes the words of another program.
 */
export class PrinterError extends Error {}

export interface ConnectionOptions {
  port?: number;
  /** The certificate authorities to trust. Only the tests replace Bambu's own. */
  ca?: readonly string[];
  /** How old the last report may be. Only the tests shorten it. */
  freshnessMs?: number;
  /** The shortest time between two requests for the full status. Only the tests shorten it. */
  requestIntervalMs?: number;
  /** Also keep the printer's error fields as sent. Only for `check-printer --raw-errors`, never the server. */
  rawErrors?: boolean;
}

export interface PrinterSnapshot {
  /** The printer's `print` report, merged from every update so far. */
  print: JsonObject;
  /** The `info` reply with the firmware modules, once the printer has sent it. */
  info: JsonObject | undefined;
  /** What the printer hasn't reported since this connection was opened. */
  missing: Section[];
  /** When the printer last reported something about its status. */
  updatedAt: Date;
  /** True when that is too long ago and the printer didn't answer a new request either. */
  stale: boolean;
  /** Only with the `rawErrors` option. */
  rawErrors?: RawErrors;
}

const MQTT_TLS_PORT = 8883;
const KEEPALIVE_SECONDS = 20;
/** The printer reports every few seconds. After this long without a report, ask before answering. */
const FRESHNESS_MS = 30_000;
/** Don't ask for the full status more often than this. */
const REQUEST_INTERVAL_MS = 5_000;
/** The sample reports are 11 to 14 KB. Anything larger than this is ignored. */
const MAX_MESSAGE_BYTES = 256 * 1024;
/** Hang up when this much arrives without completing a message, instead of storing it. */
const MAX_UNFINISHED_BYTES = 2 * MAX_MESSAGE_BYTES;
/** Ask for the full status again when the last one is older than this, to catch anything updates left out. */
const FULL_STATUS_MAX_AGE_MS = 5 * 60_000;
const VERSION_WAIT_MS = 2_000;
const CLOSE_TIMEOUT_MS = 1_000;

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
  return new PrinterError(`The connection to the printer failed: ${errorMessage(error)}`, {
    cause: error,
  });
}

function logDropped(count: number): void {
  log(`Left ${count} entries out of an oversized report from the printer.`);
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
  readonly #freshnessMs: number;
  readonly #requestIntervalMs: number;
  readonly #keepRawErrors: boolean;
  #opening: Promise<void> | undefined;
  #refreshing: Promise<void> | undefined;
  #socket: tls.TLSSocket | undefined;
  #client: MqttClient | undefined;
  #closed = false;
  #print: JsonObject | undefined;
  #info: JsonObject | undefined;
  #rawErrors: RawErrors | undefined;
  /** A message was refused since the last request for the full status. */
  #missedMessage = false;
  #askedAt = 0;
  #updatedAt = new Date(0);
  readonly #waiters = new Set<() => void>();

  constructor(config: PrinterConfig, options: ConnectionOptions = {}) {
    this.#config = config;
    this.#port = options.port ?? MQTT_TLS_PORT;
    this.#ca = options.ca ?? BAMBU_CA_CERTIFICATES;
    this.#freshnessMs = options.freshnessMs ?? FRESHNESS_MS;
    this.#requestIntervalMs = options.requestIntervalMs ?? REQUEST_INTERVAL_MS;
    this.#keepRawErrors = options.rawErrors ?? false;
  }

  get connected(): boolean {
    return this.#client?.connected ?? false;
  }

  /**
   * The latest status, connecting first if needed. Fails with a PrinterError
   * within the time limit when there is none. When the printer is connected but
   * has gone quiet, gives the last known status, marked `stale`.
   */
  async getSnapshot(options: { waitForInfo?: boolean } = {}): Promise<PrinterSnapshot> {
    const deadline = Date.now() + this.#config.timeoutMs;
    await this.#ensureOpen();
    if (!this.#isComplete() || this.#isStale()) {
      // On every call that needs it: the last request may have gone unanswered.
      this.#refreshing ??= this.#refresh(deadline).finally(() => {
        this.#refreshing = undefined;
      });
      await this.#refreshing;
    } else if (Date.now() - this.#askedAt > this.#fullStatusMaxAge()) {
      this.#askForFullStatus();
    }
    if (options.waitForInfo && this.#print) {
      await this.#waitUntil(
        () => this.#info !== undefined,
        Math.min(deadline, Date.now() + VERSION_WAIT_MS),
      );
    }

    // Only now: the connection can drop during either wait, and takes the status with it.
    const print = this.#print;
    if (!print || !("gcode_state" in print)) {
      throw new PrinterError(
        this.#client
          ? "The printer can't be reached: it accepted the connection but sent no status in time. " +
              "Check BAMBU_SERIAL, and try again."
          : "The printer closed the connection before sending its status. It accepts only a few " +
              "connections at once: close another program that is connected to it, and try again.",
      );
    }
    return {
      print,
      info: this.#info,
      missing: missingSections(print),
      updatedAt: this.#updatedAt,
      stale: this.#isStale(),
      ...(this.#rawErrors ? { rawErrors: this.#rawErrors } : {}),
    };
  }

  /** What is only partly reported, or was missed, is asked about again soon, but not waited for. */
  #fullStatusMaxAge(): number {
    if (this.#missedMessage) return this.#requestIntervalMs;
    const partial = this.#print !== undefined && isAmsPartial(this.#print);
    return partial ? this.#requestIntervalMs : FULL_STATUS_MAX_AGE_MS;
  }

  #isStale(): boolean {
    return Date.now() - this.#updatedAt.getTime() > this.#freshnessMs;
  }

  #isComplete(): boolean {
    return this.#print !== undefined && isComplete(this.#print);
  }

  /**
   * Asks for the full status and waits until nothing essential is missing and,
   * if nothing was, for any new report.
   */
  async #refresh(deadline: number): Promise<void> {
    const wasComplete = this.#isComplete();
    const before = this.#updatedAt;
    const done = () => this.#isComplete() && (!wasComplete || this.#updatedAt !== before);

    const mayAskAt = this.#askedAt + this.#requestIntervalMs;
    if (Date.now() < mayAskAt) {
      // The last request may still be answered. Ask again only once enough time has passed.
      const answered = await this.#waitUntil(done, Math.min(mayAskAt, deadline));
      // Compares the planned times, not the clock: a timer can fire a millisecond early.
      if (answered || !this.#client || mayAskAt >= deadline) return;
    }
    this.#askForFullStatus();
    await this.#waitUntil(done, deadline);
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
    let unfinishedBytes = 0;
    client.on("packetreceive", () => {
      unfinishedBytes = 0;
    });
    socket.on("data", (chunk: Buffer) => {
      unfinishedBytes += chunk.length;
      if (unfinishedBytes <= MAX_UNFINISHED_BYTES) return;
      log("Closed the connection: the printer sent a message that is far too large.");
      socket.destroy();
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
    this.#askedAt = Date.now();
    this.#missedMessage = false;
    this.#publish({ pushing: { sequence_id: "0", command: "pushall" } });
  }

  // Private, and called with exactly two payloads (both in this class): "send me your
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

  /** Handles one message. A bad one is logged and ignored: it must never stop the server. */
  #receive(payload: Buffer): void {
    if (payload.length > MAX_MESSAGE_BYTES) {
      log(`Ignored a message from the printer that is too large (${payload.length} bytes).`);
      this.#noteMissedMessage();
      return;
    }
    try {
      this.#apply(parseJson(payload.toString("utf8")));
    } catch (error) {
      // Not the error's text: a JSON error quotes the message it failed on.
      const reason = error instanceof SyntaxError ? "it isn't valid JSON" : "it can't be read";
      log(`Ignored a message from the printer: ${reason}.`);
      this.#noteMissedMessage();
      return;
    }
    this.#wake();
  }

  /**
   * The next update only says what changed since the message that was refused. So
   * without this, an error that was in there would look like no error at all.
   */
  #noteMissedMessage(): void {
    this.#missedMessage = true;
    this.#print = noteUnreadErrors(this.#print ?? {});
    if (this.#keepRawErrors) {
      this.#rawErrors = noteUnreadNames(this.#rawErrors, this.#socket?.remoteAddress);
    }
  }

  #apply(message: unknown): void {
    if (!isObject(message)) return;
    const { print, info } = message;
    if (isObject(info) && info.command === "get_version" && Array.isArray(info.module)) {
      this.#info = pick(info, INFO_FIELDS, logDropped);
    }
    // Other commands are answers to other programs' requests, not status.
    if (!isObject(print)) return;
    if (print.command !== undefined && print.command !== "push_status") return;
    // Always merged, never replaced: no report is sure to hold everything.
    // This refuses a report that is nested too deeply.
    const merged = mergeReport(this.#print ?? {}, print, logDropped);
    const rawErrors = this.#keepRawErrors
      ? captureRawErrors(this.#rawErrors, print, this.#socket?.remoteAddress)
      : undefined;
    // Together, and only when nothing went wrong, so that they always tell the same.
    this.#print = merged;
    this.#rawErrors = rawErrors;
    if (hasStatus(print)) this.#updatedAt = new Date();
  }

  /** Forgets the connection and the status that came with it. */
  #drop(): void {
    const client = this.#client;
    const socket = this.#socket;
    this.#client = undefined;
    this.#socket = undefined;
    this.#print = undefined;
    this.#info = undefined;
    this.#rawErrors = undefined;
    this.#missedMessage = false;
    this.#askedAt = 0;
    this.#updatedAt = new Date(0);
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

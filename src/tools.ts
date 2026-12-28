import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ConfigError, isTlsVerifySkipped, TLS_SKIP_WARNING } from "./config.js";
import { type PrinterConnection, PrinterError, type PrinterSnapshot } from "./connection.js";
import { errorMessage, log, redact } from "./log.js";
import type { JsonObject } from "./json.js";
import { parseAms, parseInfo, parseStatus, readErrors } from "./status.js";

/** Gives the one connection, or throws a ConfigError when settings are missing. */
export type GetConnection = () => PrinterConnection;

/** The most error entries in one answer. */
const MAX_ERRORS = 20;

const NO_AMS_DATA =
  "The printer reported no AMS data. It may have no AMS connected, or its firmware may not report it.";

const NO_ERROR_LIST =
  "The printer hasn't reported its error list yet, so it isn't known whether there are (more) errors.";

/** How many errors are active, without ever calling an unknown number zero. */
function errorCount(print: JsonObject): object {
  const { faults, listReported, truncated } = readErrors(print);
  if (!listReported) {
    return {
      activeErrors: faults.length > 0 ? `at least ${faults.length}` : null,
      activeErrorsNote: NO_ERROR_LIST,
    };
  }
  if (!truncated) return { activeErrors: faults.length };
  return {
    activeErrors: `at least ${faults.length}`,
    activeErrorsNote: "The printer's error list was too long to read completely.",
  };
}

function errorList(print: JsonObject): object {
  const { faults, listReported, truncated } = readErrors(print);
  const left = faults.length - MAX_ERRORS;
  return {
    ...(listReported ? {} : { message: NO_ERROR_LIST }),
    errors: listReported || faults.length > 0 ? faults.slice(0, MAX_ERRORS) : null,
    ...(left > 0
      ? { leftOut: `${truncated ? "At least " : ""}${left} more errors are not listed here.` }
      : {}),
  };
}

function describeProblem(error: unknown): string {
  if (error instanceof PrinterError || error instanceof ConfigError) return error.message;
  log(`Unexpected problem: ${errorMessage(error)}`);
  return `Something went wrong while reading the printer: ${errorMessage(error)}`;
}

/** Every answer goes through here: the certificate warning comes first and the access code never gets out. */
function answer(body: object, isError = false): CallToolResult {
  const warning = isTlsVerifySkipped() ? { warning: TLS_SKIP_WARNING } : {};
  return {
    content: [{ type: "text", text: redact(JSON.stringify({ ...warning, ...body }, null, 2)) }],
    ...(isError ? { isError: true } : {}),
  };
}

function freshness(snapshot: PrinterSnapshot): object {
  return {
    lastReport: snapshot.updatedAt.toISOString(),
    lastReportSecondsAgo: secondsAgo(snapshot),
    ...(snapshot.missing.length > 0 ? { notReportedYet: snapshot.missing } : {}),
  };
}

function secondsAgo({ updatedAt }: PrinterSnapshot): number {
  return Math.max(0, Math.round((Date.now() - updatedAt.getTime()) / 1000));
}

/** Old values are still useful, but must never pass for what the printer is doing now. */
function staleness(snapshot: PrinterSnapshot): string {
  return (
    `The printer is connected but has stopped reporting. These are its last known values, from ` +
    `${secondsAgo(snapshot)} seconds ago, not what it is doing now.`
  );
}

export function registerTools(server: McpServer, getConnection: GetConnection): void {
  const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

  const register = (
    name: string,
    title: string,
    description: string,
    read: (snapshot: PrinterSnapshot) => object,
  ) => {
    server.registerTool(name, { title, description, annotations: readOnly }, async () => {
      try {
        const snapshot = await getConnection().getSnapshot();
        return answer({
          ...(snapshot.stale ? { outdated: staleness(snapshot) } : {}),
          ...read(snapshot),
          ...freshness(snapshot),
        });
      } catch (error) {
        return answer({ error: describeProblem(error) }, true);
      }
    });
  };

  register(
    "get_printer_status",
    "Printer status",
    "What the Bambu Lab H2D is doing right now: job, stage, progress, layer, minutes left, speed, the " +
      "temperatures of both nozzles, the bed and the chamber (in °C, current and target; target 0 " +
      "means off), the door and the mounted tool head. Null means the printer didn't report it. Read-only.",
    ({ print }) => ({ ...parseStatus(print), ...errorCount(print) }),
  );

  register(
    "get_ams_status",
    "Filament status",
    "The filament units (AMS, AMS 2 Pro, AMS HT) and external spools of the Bambu Lab H2D: type, " +
      "color, amount left, humidity as the printer reports it (level 1 = wet to 5 = dry), and which " +
      "nozzle each one feeds. Read-only.",
    ({ print }) => {
      const { reported, ...ams } = parseAms(print);
      return { ...(reported ? {} : { message: NO_AMS_DATA }), ...ams };
    },
  );

  register(
    "get_printer_errors",
    "Printer errors",
    "The Bambu Lab H2D's active error codes, each with a link to look it up on Bambu Lab's support " +
      "site. An empty list means no active errors; null means the printer hasn't reported them yet. " +
      "Read-only.",
    ({ print }) => errorList(print),
  );

  server.registerTool(
    "get_printer_info",
    {
      title: "Printer information",
      description:
        "The Bambu Lab printer's model and firmware version, whether this computer can connect to it, " +
        "whether its certificate is checked, and whether Developer Mode is on. Use it to find out why " +
        "the other tools fail. Read-only.",
      annotations: readOnly,
    },
    async () => {
      const certificateCheck = isTlsVerifySkipped() ? "switched off" : "on";
      try {
        const snapshot = await getConnection().getSnapshot({ waitForInfo: true });
        return answer({
          ...parseInfo(snapshot.print, snapshot.info),
          connection: {
            healthy: !snapshot.stale,
            connected: true,
            certificateCheck,
            ...(snapshot.stale ? { problem: staleness(snapshot) } : {}),
            ...freshness(snapshot),
          },
        });
      } catch (error) {
        return answer({
          model: null,
          firmware: null,
          developerMode: null,
          connection: {
            healthy: false,
            connected: false,
            certificateCheck,
            problem: describeProblem(error),
          },
        });
      }
    },
  );
}

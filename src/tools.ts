import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ConfigError, isTlsVerifySkipped, TLS_SKIP_WARNING } from "./config.js";
import { type PrinterConnection, PrinterError, type PrinterSnapshot } from "./connection.js";
import { errorMessage, log, redact } from "./log.js";
import type { JsonObject } from "./json.js";
import { cutShort } from "./sections.js";
import { type ErrorReport, parseAms, parseInfo, parseStatus, readErrors } from "./status.js";

/** Gives the one connection, or throws a ConfigError when settings are missing. */
export type GetConnection = () => PrinterConnection;

/** The most error entries in one answer. */
const MAX_ERRORS = 20;

const NO_AMS_DATA =
  "The printer reported no AMS data. It may have no AMS connected, or its firmware may not report it.";

const NO_ERROR_LIST =
  "The printer hasn't reported its error list yet, so it isn't known whether there are (more) errors.";

const NOT_SHOWN = "Bambu publishes no message for these codes, and the printer doesn't show them.";

const AMS_CUT =
  "Part of the AMS data was too long or couldn't be read, and was left out. There may be more units or spools.";

const NOZZLES_CUT =
  "Part of the data about the nozzles and tool head was too long or couldn't be read, and was left " +
  "out. There may be more nozzles.";

/** Why the errors we know of may not be all of them, or null when they are. */
function errorsNote({ listReported, truncated, entriesSent, faults }: ErrorReport): string | null {
  if (truncated) {
    const problem =
      entriesSent === null
        ? "Part of the printer's error report couldn't be read"
        : `The printer's error list was too long to read completely (${entriesSent} entries)`;
    return (
      `${problem}, so ` +
      (faults.length > 0 ? "there may be more errors." : "it isn't known whether there are errors.")
    );
  }
  return listReported ? null : NO_ERROR_LIST;
}

/** How many errors are active, without ever calling an unknown number zero. */
function errorCount(print: JsonObject): object {
  const report = readErrors(print);
  const count = report.faults.length;
  const activeErrorsNote = errorsNote(report);
  const hidden = report.notShown.length;
  return {
    ...(activeErrorsNote === null
      ? { activeErrors: count }
      : { activeErrors: count > 0 ? `at least ${count}` : null, activeErrorsNote }),
    ...(hidden > 0
      ? { errorsNotShownOnPrinter: activeErrorsNote === null ? hidden : `at least ${hidden}` }
      : {}),
  };
}

/** The codes that don't count as active errors, so that they are never silently dropped. */
function notShownList({ notShown, truncated }: ErrorReport): object {
  if (notShown.length === 0) return {};
  const left = notShown.length - MAX_ERRORS;
  return {
    notShownOnPrinter: notShown.slice(0, MAX_ERRORS).map(({ code, kind }) => ({ code, kind })),
    notShownOnPrinterNote: NOT_SHOWN,
    ...(left > 0
      ? {
          notShownOnPrinterLeftOut: `${truncated ? "At least " : ""}${left} more of these codes are not listed here.`,
        }
      : {}),
  };
}

function errorList(print: JsonObject): object {
  const report = readErrors(print);
  const { faults, truncated } = report;
  const message = errorsNote(report);
  const left = faults.length - MAX_ERRORS;
  return {
    ...(message === null ? {} : { message }),
    errors: message === null || faults.length > 0 ? faults.slice(0, MAX_ERRORS) : null,
    ...(left > 0
      ? { leftOut: `${truncated ? "At least " : ""}${left} more errors are not listed here.` }
      : {}),
    ...notShownList(report),
  };
}

function nozzlesNote(print: JsonObject): object {
  return cutShort(print).sections.has("nozzles and tool head") ? { nozzlesNote: NOZZLES_CUT } : {};
}

function amsStatus(print: JsonObject): object {
  const { reported, ...ams } = parseAms(print);
  const message = cutShort(print).sections.has("AMS") ? AMS_CUT : reported ? null : NO_AMS_DATA;
  return { ...(message === null ? {} : { message }), ...ams, ...nozzlesNote(print) };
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
      "means off), the door, the mounted tool head and the number of active errors. " +
      "`errorsNotShownOnPrinter` counts codes that the printer reports but doesn't show on its own " +
      'screen; they are not active errors. "At least" a number means that the error list wasn\'t read ' +
      "completely. Null means the printer didn't report it. Read-only.",
    ({ print }) => ({ ...parseStatus(print), ...nozzlesNote(print), ...errorCount(print) }),
  );

  register(
    "get_ams_status",
    "Filament status",
    "The filament units (AMS, AMS 2 Pro, AMS HT) and external spools of the Bambu Lab H2D: type, " +
      "color (#RRGGBBAA, where #00000000 is transparent), amount left, humidity as the printer reports " +
      "it (level 1 = wet to 5 = dry), and which nozzle each one feeds. Read-only.",
    ({ print }) => amsStatus(print),
  );

  register(
    "get_printer_errors",
    "Printer errors",
    "The Bambu Lab H2D's active error codes, each with a link to look it up on Bambu Lab's support " +
      "site. An empty list means no active errors; null means it isn't known whether there are any; " +
      "`message` then says why. `notShownOnPrinter` lists codes that the printer reports but doesn't show " +
      "on its own screen, because Bambu Lab publishes no message for them; they are not active errors. Read-only.",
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

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ConfigError, isTlsVerifySkipped, TLS_SKIP_WARNING } from "./config.js";
import { type PrinterConnection, PrinterError, type PrinterSnapshot } from "./connection.js";
import { errorMessage, log, redact } from "./log.js";
import { parseAms, parseErrors, parseInfo, parseStatus } from "./status.js";

/** Gives the one connection, or throws a ConfigError when settings are missing. */
export type GetConnection = () => PrinterConnection;

const PARTIAL_NOTE =
  "The printer didn't send its full status in time, so some fields may be missing. Try again shortly.";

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
    lastUpdate: snapshot.updatedAt.toISOString(),
    ...(snapshot.complete ? {} : { note: PARTIAL_NOTE }),
  };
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
        return answer({ ...read(snapshot), ...freshness(snapshot) });
      } catch (error) {
        return answer({ error: describeProblem(error) }, true);
      }
    });
  };

  register(
    "get_printer_status",
    "Printer status",
    "What the Bambu Lab H2D is doing right now: job, progress, layer, minutes left, speed, the " +
      "temperatures of both nozzles, the bed and the chamber (in °C, current and target; target 0 " +
      "means off), the door and the mounted tool head. Null means the printer didn't report it. Read-only.",
    ({ print }) => ({ ...parseStatus(print), activeErrors: parseErrors(print).length }),
  );

  register(
    "get_ams_status",
    "Filament status",
    "The filament units (AMS, AMS 2 Pro, AMS HT) and external spools of the Bambu Lab H2D: type, " +
      "color, amount left, humidity as the printer reports it (level 1 = wet to 5 = dry), and which " +
      "nozzle each one feeds. Read-only.",
    ({ print }) => parseAms(print),
  );

  register(
    "get_printer_errors",
    "Printer errors",
    "The Bambu Lab H2D's active error codes, each with a link to look it up on Bambu Lab's support " +
      "site. An empty list means no active errors. Read-only.",
    ({ print }) => ({ errors: parseErrors(print) }),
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
          connection: { connected: true, certificateCheck, ...freshness(snapshot) },
        });
      } catch (error) {
        return answer({
          model: null,
          firmware: null,
          developerMode: null,
          connection: { connected: false, certificateCheck, problem: describeProblem(error) },
        });
      }
    },
  );
}

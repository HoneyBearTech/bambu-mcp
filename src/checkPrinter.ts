import {
  ConfigError,
  isTlsVerifySkipped,
  loadConfig,
  type PrinterConfig,
  TLS_SKIP_WARNING,
} from "./config.js";
import {
  type ConnectionOptions,
  PrinterConnection,
  PrinterError,
  type PrinterSnapshot,
} from "./connection.js";
import { errorMessage, redact } from "./log.js";
import { describeRawErrors, makeChecker } from "./rawErrors.js";
import { summarize } from "./summary.js";

/** The summary and the raw error fields, with every text from the printer checked. */
function describeForSharing(snapshot: PrinterSnapshot, config: PrinterConfig): string {
  const raw = snapshot.rawErrors;
  if (!raw) throw new PrinterError("The printer's raw error fields are missing.");
  const check = makeChecker({
    accessCode: config.accessCode,
    serial: config.serial,
    addresses: [config.host, raw.address],
    names: raw.names,
    namesLost: raw.namesLost,
  });
  return `${summarize(snapshot, check.text)}\n\n${describeRawErrors(raw, check)}`;
}

/** Only our own messages are sure to hold nothing private: any other error can quote anything. */
function describeFailure(error: unknown, forSharing: boolean): string {
  const isOurs =
    (error instanceof PrinterError && error.cause === undefined) || error instanceof ConfigError;
  return forSharing && !isOurs ? "something unexpected went wrong." : errorMessage(error);
}

/**
 * Connects once, prints a short summary and gives the exit code: 0 when the
 * printer answered. With `--raw-errors` it also prints the printer's error
 * fields as sent, for sharing: without the job name, and with texts checked.
 */
export async function checkPrinter(
  options: ConnectionOptions = {},
  args: readonly string[] = [],
): Promise<number> {
  const rawErrors = args.includes("--raw-errors");
  const print = (text: string) => process.stdout.write(`${redact(text)}\n`);
  if (isTlsVerifySkipped()) print(`${TLS_SKIP_WARNING}\n`);
  let connection: PrinterConnection | undefined;
  try {
    const config = loadConfig();
    connection = new PrinterConnection(config, { ...options, rawErrors });
    const snapshot = await connection.getSnapshot({ waitForInfo: true });
    const text = rawErrors ? describeForSharing(snapshot, config) : summarize(snapshot);
    print(`Connected to the printer.\n\n${text}`);
    return 0;
  } catch (error) {
    process.stderr.write(`Check failed: ${describeFailure(error, rawErrors)}\n`);
    return 1;
  } finally {
    await connection?.close();
  }
}

if (import.meta.main) process.exitCode = await checkPrinter({}, process.argv.slice(2));

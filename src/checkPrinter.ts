import { isTlsVerifySkipped, loadConfig, TLS_SKIP_WARNING } from "./config.js";
import { type ConnectionOptions, PrinterConnection } from "./connection.js";
import { errorMessage, redact } from "./log.js";
import { describeRawErrors, makeScrubber } from "./rawErrors.js";
import { summarize } from "./summary.js";

/**
 * Connects once, prints a short summary and gives the exit code: 0 when the
 * printer answered. With `--raw-errors` it also prints the printer's error
 * fields as sent, for sharing: without the job name, and scrubbed.
 */
export async function checkPrinter(
  options: ConnectionOptions = {},
  args: readonly string[] = [],
): Promise<number> {
  const rawErrors = args.includes("--raw-errors");
  let scrub = (text: string) => text;
  const print = (text: string) => process.stdout.write(`${redact(scrub(text))}\n`);
  if (isTlsVerifySkipped()) print(`${TLS_SKIP_WARNING}\n`);
  let connection: PrinterConnection | undefined;
  try {
    const config = loadConfig();
    const settings = [config.accessCode, config.serial, config.host];
    if (rawErrors) scrub = makeScrubber(settings);
    connection = new PrinterConnection(config, { ...options, rawErrors });
    const snapshot = await connection.getSnapshot({ waitForInfo: true });
    const raw = snapshot.rawErrors;
    if (raw) scrub = makeScrubber([...settings, ...raw.hide]);
    print(`Connected to the printer.\n\n${summarize(snapshot, { showJobName: !rawErrors })}`);
    if (raw) print(`\n${describeRawErrors(raw)}`);
    return 0;
  } catch (error) {
    process.stderr.write(`Check failed: ${scrub(errorMessage(error))}\n`);
    return 1;
  } finally {
    await connection?.close();
  }
}

if (import.meta.main) process.exitCode = await checkPrinter({}, process.argv.slice(2));

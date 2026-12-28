import { isTlsVerifySkipped, loadConfig, TLS_SKIP_WARNING } from "./config.js";
import { type ConnectionOptions, PrinterConnection } from "./connection.js";
import { errorMessage, redact } from "./log.js";
import { summarize } from "./summary.js";

/** Connects once, prints a short summary and gives the exit code: 0 when the printer answered. */
export async function checkPrinter(options: ConnectionOptions = {}): Promise<number> {
  const print = (text: string) => process.stdout.write(`${redact(text)}\n`);
  if (isTlsVerifySkipped()) print(`${TLS_SKIP_WARNING}\n`);
  let connection: PrinterConnection | undefined;
  try {
    connection = new PrinterConnection(loadConfig(), options);
    const snapshot = await connection.getSnapshot({ waitForInfo: true });
    print(`Connected to the printer.\n\n${summarize(snapshot)}`);
    return 0;
  } catch (error) {
    process.stderr.write(`Check failed: ${errorMessage(error)}\n`);
    return 1;
  } finally {
    await connection?.close();
  }
}

if (import.meta.main) process.exitCode = await checkPrinter();

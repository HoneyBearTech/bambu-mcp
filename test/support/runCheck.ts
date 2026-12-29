import "../setup.js";
import { checkPrinter } from "../../src/checkPrinter.js";
import { PrinterConnection, PrinterError } from "../../src/connection.js";

const failure = process.env.BAMBU_TEST_FAILURE;
if (failure) {
  const cause = new Error(failure);
  const quoted = process.env.BAMBU_TEST_FAILURE_KIND === "quoted";
  PrinterConnection.prototype.getSnapshot = () =>
    Promise.reject(quoted ? new PrinterError(failure, { cause }) : cause);
}

// The real connection check, pointed at the fake printer.
process.exitCode = await checkPrinter(
  {
    port: Number(process.env.BAMBU_TEST_PORT),
    ca: [process.env.BAMBU_TEST_CA!],
  },
  process.argv.slice(2),
);

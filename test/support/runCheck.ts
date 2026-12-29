import "../setup.js";
import { checkPrinter } from "../../src/checkPrinter.js";

// The real connection check, pointed at the fake printer.
process.exitCode = await checkPrinter(
  {
    port: Number(process.env.BAMBU_TEST_PORT),
    ca: [process.env.BAMBU_TEST_CA!],
  },
  process.argv.slice(2),
);

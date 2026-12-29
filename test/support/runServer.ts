import "../setup.js";
import { PrinterConnection } from "../../src/connection.js";
import { runServer } from "../../src/server.js";

const rawErrors = process.env.BAMBU_TEST_RAW_ERRORS === "true";
if (rawErrors) {
  const { getSnapshot } = PrinterConnection.prototype;
  PrinterConnection.prototype.getSnapshot = async function (...args) {
    const snapshot = await getSnapshot.apply(this, args);
    process.stderr.write(`snapshot ${"rawErrors" in snapshot ? "with" : "without"} raw errors\n`);
    return snapshot;
  };
}

// The real server, pointed at the fake printer's port and certificate authority.
await runServer({
  port: Number(process.env.BAMBU_TEST_PORT),
  ca: [process.env.BAMBU_TEST_CA!],
  ...(process.env.BAMBU_TEST_FRESHNESS_MS
    ? { freshnessMs: Number(process.env.BAMBU_TEST_FRESHNESS_MS) }
    : {}),
  ...(process.env.BAMBU_TEST_REQUEST_INTERVAL_MS
    ? { requestIntervalMs: Number(process.env.BAMBU_TEST_REQUEST_INTERVAL_MS) }
    : {}),
  // The type doesn't allow it. The server has to ignore it anyway.
  ...((rawErrors ? { rawErrors } : {}) as object),
});

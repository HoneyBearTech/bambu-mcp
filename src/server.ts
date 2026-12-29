import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { isTlsVerifySkipped, loadConfig, TLS_SKIP_WARNING } from "./config.js";
import { type ConnectionOptions, PrinterConnection } from "./connection.js";
import { errorMessage, log } from "./log.js";
import { registerTools } from "./tools.js";
import { APP_VERSION } from "./version.js";

/** Runs the MCP server on stdin/stdout until the chat app goes away. */
export async function runServer(options: Omit<ConnectionOptions, "rawErrors"> = {}): Promise<void> {
  // Settings are read on first use, so the server starts and lists its tools
  // even when they are missing or the printer is off.
  let connection: PrinterConnection | undefined;
  const getConnection = () => {
    connection ??= new PrinterConnection(loadConfig(), {
      ...options,
      // Whatever the caller passes: what the chat app gets never includes raw fields.
      rawErrors: false,
    });
    return connection;
  };

  let stopping = false;
  const stop = async (exitCode = 0) => {
    if (stopping) return;
    stopping = true;
    await connection?.close();
    process.exit(exitCode);
  };
  const crash = (error: unknown) => {
    log(`Unexpected problem, stopping: ${errorMessage(error)}`);
    void stop(1);
  };
  process.stdin.once("end", () => void stop());
  process.stdin.once("close", () => void stop());
  process.stdout.once("error", () => void stop());
  process.once("SIGINT", () => void stop());
  process.once("SIGTERM", () => void stop());
  process.once("uncaughtException", crash);
  process.once("unhandledRejection", crash);

  const server = new McpServer({ name: "bambu", version: APP_VERSION });
  registerTools(server, getConnection);
  await server.connect(new StdioServerTransport());
  if (isTlsVerifySkipped()) log(TLS_SKIP_WARNING);
  log("Bambu MCP server running on stdio");
}

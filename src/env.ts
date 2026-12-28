import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";

const sourceDirectory = path.dirname(fileURLToPath(import.meta.url));
export const projectRoot = path.resolve(sourceDirectory, "..");

// The test suite sets BAMBU_MCP_SKIP_DOTENV so a real .env (address, serial,
// access code) can never leak into a test run.
if (!process.env.BAMBU_MCP_SKIP_DOTENV) {
  // quiet: dotenv otherwise prints a banner to stdout, and stdout belongs to
  // the MCP protocol (JSON-RPC only).
  dotenv.config({ path: path.resolve(projectRoot, ".env"), quiet: true });
}

// The MQTT library logs every value it sends, the access code included, when
// DEBUG is set (in the shell, by the chat app or in .env). It reads DEBUG when
// it loads, so connection.ts imports this file before it.
delete process.env.DEBUG;

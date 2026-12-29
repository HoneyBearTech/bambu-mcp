import dotenv from "dotenv";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const sourceDirectory = path.dirname(fileURLToPath(import.meta.url));
export const projectRoot = path.resolve(sourceDirectory, "..");

/**
 * Fills in settings the starting program didn't give from the project's .env.
 *
 * Only dotenv's parser is used. Its config() can be steered by DOTENV_*
 * variables, which could make a stale .env beat the chat app's settings or
 * print to stdout, and stdout belongs to the MCP protocol (JSON-RPC only).
 */
function loadEnvFile(): void {
  let content: string;
  try {
    content = fs.readFileSync(path.join(projectRoot, ".env"), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") process.stderr.write(`Could not read the .env file (${code}).\n`);
    return;
  }
  for (const [name, value] of Object.entries(dotenv.parse(content))) {
    if (name.startsWith("BAMBU_") && process.env[name] === undefined) process.env[name] = value;
  }
}

// The test suite sets BAMBU_MCP_SKIP_DOTENV so a real .env (address, serial,
// access code) can never leak into a test run.
if (!process.env.BAMBU_MCP_SKIP_DOTENV) loadEnvFile();

// The MQTT library logs every value it sends, the access code included, when
// DEBUG is set (in the shell or by the chat app). It reads DEBUG when it
// loads, so connection.ts imports this file before it.
delete process.env.DEBUG;

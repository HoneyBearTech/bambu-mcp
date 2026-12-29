import { spawn } from "node:child_process";
import path from "node:path";
import { ACCESS_CODE, SERIAL, type FakePrinter } from "./fakePrinter.js";

export const repo = path.resolve(import.meta.dirname, "..", "..");
const setup = path.join(repo, "test", "setup.ts");

export function printerSettings(
  printer: Pick<FakePrinter, "port" | "ca">,
  overrides: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  return {
    BAMBU_HOST: "127.0.0.1",
    BAMBU_SERIAL: SERIAL,
    BAMBU_ACCESS_CODE: ACCESS_CODE,
    BAMBU_TIMEOUT_SECONDS: "5",
    BAMBU_TEST_PORT: String(printer.port),
    BAMBU_TEST_CA: printer.ca,
    ...overrides,
  };
}

/** Starts a script the way a chat app does. The network guard is always loaded first. */
export function start(
  script: string,
  settings: NodeJS.ProcessEnv = {},
  args: readonly string[] = [],
) {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--import", setup, path.join(repo, script), ...args],
    { cwd: repo, env: { ...process.env, BAMBU_TEST_CHILD: "1", ...settings } },
  );
  const output = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk) => {
    output.stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output.stderr += chunk;
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on("close", (code, signal) => resolve({ code, signal }));
  });

  const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const lines = () => output.stdout.split("\n").filter(Boolean);
  let nextId = 1;
  const request = async (method: string, params: object = {}): Promise<any> => {
    const id = nextId++;
    send({ jsonrpc: "2.0", id, method, params });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      for (const line of output.stdout.split("\n").slice(0, -1)) {
        const message = JSON.parse(line);
        if (message.id === id) return message.result ?? message;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`No reply to ${method}. stderr: ${output.stderr}`);
  };
  const initialize = async () => {
    const result = await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    return result;
  };
  const callTool = (name: string) => request("tools/call", { name, arguments: {} });
  return { child, output, exited, lines, request, initialize, callTool };
}

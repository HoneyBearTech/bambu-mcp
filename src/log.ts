// Everything the program says outside the MCP protocol goes through here, and
// everything it says anywhere goes through redact(): the access code must never
// be shown, whatever a library puts in an error message.

const secrets = new Set<string>();

export function registerSecret(secret: string): void {
  if (!secret) return;
  secrets.add(secret);
  // The same value as it would look inside a JSON string.
  secrets.add(JSON.stringify(secret).slice(1, -1));
}

export function redact(text: string): string {
  let result = text;
  for (const secret of secrets) result = result.replaceAll(secret, "[hidden]");
  return result;
}

export function errorMessage(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error));
}

/** Logs to stderr. stdout belongs to the MCP protocol. */
export function log(message: string): void {
  process.stderr.write(`${redact(message)}\n`);
}

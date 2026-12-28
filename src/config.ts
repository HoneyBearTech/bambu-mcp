import "./env.js";
import net from "node:net";
import { registerSecret } from "./log.js";

export interface PrinterConfig {
  host: string;
  serial: string;
  accessCode: string;
  timeoutMs: number;
  /** True only when the owner switched the certificate check off. */
  skipTlsVerify: boolean;
}

export class ConfigError extends Error {}

const DEFAULT_TIMEOUT_SECONDS = 10;
const MAX_TIMEOUT_SECONDS = 120;

export const TLS_SKIP_WARNING =
  "WARNING: the printer's certificate check is switched off (BAMBU_INSECURE_SKIP_TLS_VERIFY=true). " +
  "Another device on your network could pretend to be the printer and capture your access code. " +
  "Remove that setting to switch the check back on.";

/** Only the exact word "true" switches the certificate check off. */
export function isTlsVerifySkipped(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BAMBU_INSECURE_SKIP_TLS_VERIFY?.trim().toLowerCase() === "true";
}

/** Reads and checks the settings. Error messages name settings, never their values. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): PrinterConfig {
  const host = env.BAMBU_HOST?.trim() ?? "";
  const serial = env.BAMBU_SERIAL?.trim() ?? "";
  const accessCode = env.BAMBU_ACCESS_CODE?.trim() ?? "";
  registerSecret(accessCode);

  const missing = Object.entries({
    BAMBU_HOST: host,
    BAMBU_SERIAL: serial,
    BAMBU_ACCESS_CODE: accessCode,
  })
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length > 0) {
    throw new ConfigError(
      `Missing setting${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}. ` +
        "Set them in your chat app's server settings or in the .env file (see README.md).",
    );
  }

  if (net.isIP(host) === 0 && !/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(host)) {
    throw new ConfigError(
      "BAMBU_HOST must be just the printer's address, without http:// or a port number.",
    );
  }
  // The serial becomes part of an MQTT topic, where characters such as # and + are wildcards.
  if (!/^[A-Za-z0-9]+$/.test(serial)) {
    throw new ConfigError("BAMBU_SERIAL must contain only letters and digits.");
  }

  const timeoutText = env.BAMBU_TIMEOUT_SECONDS?.trim();
  const timeoutSeconds = timeoutText ? Number(timeoutText) : DEFAULT_TIMEOUT_SECONDS;
  if (!(timeoutSeconds >= 1 && timeoutSeconds <= MAX_TIMEOUT_SECONDS)) {
    throw new ConfigError(
      `BAMBU_TIMEOUT_SECONDS must be a number from 1 to ${MAX_TIMEOUT_SECONDS}.`,
    );
  }

  return {
    host,
    serial,
    accessCode,
    timeoutMs: timeoutSeconds * 1000,
    skipTlsVerify: isTlsVerifySkipped(env),
  };
}

export type JsonObject = Record<string, unknown>;

export function isObject(value: unknown): value is JsonObject {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value) && !JSON.isRawJSON(value)
  );
}

/** Real numbers are far shorter. A longer one is not compared, but taken as inexact. */
const MAX_NUMBER_LENGTH = 64;

/** The digits and the power of ten of a number as it is written, so that 1.50 and 15e-1 are the same. */
function decimal(text: string): string | null {
  const [, whole, fraction = "", power = "0"] =
    /^-?(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(text) ?? [];
  if (whole === undefined) return null;
  const digits = (whole + fraction).replace(/^0+/, "");
  const significant = digits.replace(/0+$/, "");
  if (!significant) return "0";
  return `${significant}e${Number(power) - fraction.length + digits.length - significant.length}`;
}

/** Whether a number that was read is the one that was written, and not one that it was rounded to. */
function isExact(value: number, source: string): boolean {
  if (String(value) === source) return true;
  return source.length <= MAX_NUMBER_LENGTH && decimal(String(value)) === decimal(source);
}

/** How many levels a report may have. Real ones have about 7. */
export const MAX_DEPTH = 32;

/** Throws when a value has more levels than this below it. */
export function checkDepth(value: unknown, levels: number): void {
  if (levels < 0) throw new Error("the report is nested too deeply");
  // A number that is kept as it was written is a single value, not an object.
  if (typeof value !== "object" || value === null || JSON.isRawJSON(value)) return;
  for (const child of Object.values(value)) checkDepth(child, levels - 1);
}

/**
 * Whether a number in this JSON could be one that reading rounds. Numbers of up to
 * 15 digits without an exponent never are. It also finds such digits in texts,
 * which only costs time.
 */
const MAY_ROUND = /[\d.]{16}|\d[eE][+-]?\d/;

/**
 * Reads JSON without ever rounding a number to another: 196618.00000000001 would
 * become a valid code, and 1e-400 would become 0. Such a number becomes a
 * JSON.rawJSON value, which holds it as it was written. No text or object in the
 * JSON can pass for one. Ordinary decimals, such as 24.6, stay numbers.
 */
export function parseJson(text: string): unknown {
  const message: unknown = JSON.parse(text);
  // Looking at every number is slow for a large message, and rarely needed.
  if (!MAY_ROUND.test(text)) return message;
  // The second reading goes through the levels by recursion, unlike the first, so
  // this comes before it. The report itself is one level down in the message.
  checkDepth(message, MAX_DEPTH + 1);
  return JSON.parse(text, (_key, value, { source }) => {
    if (typeof value !== "number") return value;
    // Every number has a source. Without one there is no telling whether it is right.
    if (source === undefined) throw new Error("a number can't be checked");
    return isExact(value, source) ? value : JSON.rawJSON(source);
  });
}

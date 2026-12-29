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

/**
 * Reads JSON without ever rounding a number to another: 196618.00000000001 would
 * become a valid code, and 1e-400 would become 0. Such a number becomes a
 * JSON.rawJSON value, which holds it as it was written. No text or object in the
 * JSON can pass for one. Ordinary decimals, such as 24.6, stay numbers.
 */
export function parseJson(text: string): unknown {
  return JSON.parse(text, (_key, value, { source }) => {
    if (typeof value !== "number") return value;
    // Every number has a source. Without one there is no telling whether it is right.
    if (source === undefined) throw new Error("a number can't be checked");
    return isExact(value, source) ? value : JSON.rawJSON(source);
  });
}

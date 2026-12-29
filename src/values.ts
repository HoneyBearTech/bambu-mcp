// How single values from the printer are read. The merge uses the same rules as
// the parser when a value is too long to keep as it is.

/** Real texts are far shorter, and the answers show at most 200 characters of one. */
export const MAX_KEPT_TEXT = 256;

export function num(value: unknown): number | null {
  if (typeof value === "string" && value.trim() === "") return null;
  if (typeof value !== "number" && typeof value !== "string") return null;
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
}

/** A text without control characters, or with spaces around it. */
export function cleanText(value: string): string {
  return value.replace(/\p{C}+/gu, " ").trim();
}

/**
 * An entry's id as a number: a whole number, or a text of only digits. Anything
 * else (" ", "1e0", -1...) is null and never stands for a real part.
 */
export function idNumber(entry: { readonly id?: unknown }): number | null {
  const id = typeof entry.id === "string" && /^\d+$/.test(entry.id) ? Number(entry.id) : entry.id;
  return typeof id === "number" && Number.isInteger(id) && id >= 0 && id <= 255 ? id : null;
}

/**
 * The start of a text, in memory of its own. What slice() gives can point into
 * the original, which then stays in memory as a whole. Decoding bytes always
 * makes a new string, and UTF-16 keeps every character as it was.
 */
function startOf(text: string): string {
  return Buffer.from(text.slice(0, MAX_KEPT_TEXT), "utf16le").toString("utf16le");
}

/**
 * What a single value is, which decides what is kept of a long one:
 *   text    free text: its start
 *   number  the number it stands for
 *   bits    flags as hex digits: nothing, as no real one is that long
 *   tag     only whether it is all zeros matters: its start, without leading zeros
 *   id      always kept as a number, long or not
 */
export type Kind = "text" | "number" | "bits" | "tag" | "id";

/**
 * What to keep of a single value, so that the parser reads the same from it as
 * from the original. Only a text can lose its end. `lost` is true when it did,
 * or when nothing could be made of a long value.
 */
export function keep(value: unknown, kind: Kind): { kept: unknown; lost: boolean } {
  if (kind === "id") return { kept: idNumber({ id: value }), lost: false };
  if (typeof value === "object") return { kept: null, lost: false };
  if (typeof value !== "string" || value.length <= MAX_KEPT_TEXT)
    return { kept: value, lost: false };
  if (kind === "text") {
    const clean = cleanText(value);
    return { kept: startOf(clean) || null, lost: clean.length > MAX_KEPT_TEXT };
  }
  if (kind === "tag") return { kept: startOf(value.replace(/^0+/, "")), lost: false };
  const kept = kind === "number" ? num(value) : null;
  return { kept, lost: kept === null };
}

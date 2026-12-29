// How single values from the printer are read. The merge uses the same rules as
// the parser when a value is too long to keep as it is.

/** The most characters of a text in an answer. */
export const MAX_SHOWN_TEXT = 200;
/** Real texts are far shorter. */
export const MAX_KEPT_TEXT = 256;

/** Any number, also with decimals, such as a temperature. */
export function num(value: unknown): number | null {
  if (typeof value === "string" && value.trim() === "") return null;
  if (typeof value !== "number" && typeof value !== "string") return null;
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
}

/**
 * The smallest and largest value of each kind of whole number. `state` is for
 * numbers with -1 for "none" or "unknown".
 */
const LIMITS = {
  whole: [0, Number.MAX_SAFE_INTEGER],
  state: [-1, Number.MAX_SAFE_INTEGER],
  uint32: [0, 0xffffffff],
  uint16: [0, 0xffff],
  id: [0, 255],
} as const;
export type WholeKind = keyof typeof LIMITS;

/** More digits than this are too many for any kind, and converting them could round. */
const MAX_DIGITS = String(Number.MAX_SAFE_INTEGER).length;

/** The number that a text of only digits, or "-1", stands for, or null. */
function exactNumber(value: string): number | null {
  const text = value.trim();
  if (text === "-1") return -1;
  if (!/^\d+$/.test(text)) return null;
  const digits = text.replace(/^0+(?=\d)/, "");
  return digits.length <= MAX_DIGITS ? Number(digits) : null;
}

/**
 * A whole number within the limits of its kind, or null. A text has to be plain
 * digits: Number() would round "1e-400" to 0 and "4294967295.00000001" to a
 * valid code.
 */
export function wholeNumber(value: unknown, kind: WholeKind = "whole"): number | null {
  const number = typeof value === "string" ? exactNumber(value) : value;
  const [smallest, largest] = LIMITS[kind];
  if (typeof number !== "number" || !Number.isSafeInteger(number)) return null;
  // Adding 0 makes -0 a plain 0.
  return number >= smallest && number <= largest ? number + 0 : null;
}

/** Flag fields are hex digits, up to 128 bits. */
export function hexBits(value: unknown): bigint | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!/^[0-9a-f]+$/i.test(text)) return null;
  const digits = text.replace(/^0+(?=.)/, "");
  return digits.length <= 32 ? BigInt(`0x${digits}`) : null;
}

/** A text without control characters, or with spaces around it. */
export function cleanText(value: string): string {
  return value.replace(/\p{C}+/gu, " ").trim();
}

/**
 * A code or name that only means something as a whole, such as a color or a
 * state. Too long, it is null: its start could be another, valid one.
 */
export function word(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = cleanText(value);
  return clean.length <= MAX_SHOWN_TEXT ? clean || null : null;
}

/** An entry's id as a number. Anything else (" ", "1e0", -1...) is null and never stands for a real part. */
export function idNumber(entry: { readonly id?: unknown }): number | null {
  return wholeNumber(entry.id, "id");
}

/**
 * At most the first 256 characters of a text, in memory of its own. What
 * slice(), trim() and replace() give can point into the original, which then
 * stays in memory as a whole. Decoding bytes always makes a new string, and
 * UTF-16 keeps every character as it was. Every text that is kept goes through here.
 */
function ownCopy(text: string): string {
  return Buffer.from(text.slice(0, MAX_KEPT_TEXT), "utf16le").toString("utf16le");
}

/**
 * What a single value is, which decides what is kept of it:
 *   text    free text: its start
 *   word    a text that is only valid as a whole
 *   number  any number
 *   whole, state, uint32, uint16, id
 *           a whole number within limits
 *   bits    flags as hex digits
 *   tag     only whether it is all zeros matters: its start, without leading zeros
 */
export type Kind = "text" | "word" | "number" | WholeKind | "bits" | "tag";

const isBlank = (value: unknown) => typeof value === "string" && value.trim() === "";

/** The number or text to keep of a value, or null when it can't be right. */
function read(value: string | number, kind: Kind): string | number | null {
  switch (kind) {
    case "text":
    case "tag":
    case "word": {
      if (typeof value === "number") return value;
      if (kind === "word" && cleanText(value).length > MAX_SHOWN_TEXT) return null;
      if (value.length <= MAX_KEPT_TEXT) return ownCopy(value);
      return ownCopy(kind === "tag" ? value.replace(/^0+/, "") : cleanText(value));
    }
    case "number":
      return num(value);
    case "bits":
      // Only an AMS unit's `info` is also read as a number.
      return typeof value === "number"
        ? wholeNumber(value)
        : (hexBits(value)?.toString(16) ?? null);
    default:
      return wholeNumber(value, kind);
  }
}

/**
 * What to keep of a single value, so that the parser reads the same from it as
 * from the original. Only a text can lose its end. `lost` is true when it did,
 * or when there was a value that can't be right.
 */
export function keep(value: unknown, kind: Kind): { kept: unknown; lost: boolean } {
  if (JSON.isRawJSON(value)) {
    // A number that reading would round: see parseJson. That is fine for a
    // temperature, but it can't be a whole number, a code or flags. A text field
    // with a number in it means nothing, whatever the number.
    const canRound = kind === "number" || kind === "text" || kind === "word" || kind === "tag";
    return canRound ? keep(Number(value.rawJSON), kind) : { kept: null, lost: kind !== "id" };
  }
  if (typeof value !== "string" && typeof value !== "number") return { kept: null, lost: false };
  const kept = read(value, kind);
  // Blank means that there is no value, not that it is wrong. An entry with an
  // unreadable id is no part of an H2D, so nothing is lost with it.
  if (kept === null) return { kept, lost: kind !== "id" && !isBlank(value) };
  const isCut =
    kind === "text" &&
    typeof value === "string" &&
    value.length > MAX_KEPT_TEXT &&
    cleanText(value).length > MAX_KEPT_TEXT;
  return { kept, lost: isCut };
}

// How single values from the printer are read. The merge uses the same rules as
// the parser when a value is too long to keep as it is.

/** The most characters of a text in an answer. */
export const MAX_SHOWN_TEXT = 200;
/** Real texts are far shorter. */
export const MAX_KEPT_TEXT = 256;

export function num(value: unknown): number | null {
  if (typeof value === "string" && value.trim() === "") return null;
  if (typeof value !== "number" && typeof value !== "string") return null;
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
}

/** The largest value of each kind of whole number. None can be negative. */
const LARGEST = { whole: Number.MAX_SAFE_INTEGER, uint16: 0xffff, uint32: 0xffffffff };
export type WholeKind = keyof typeof LARGEST;

/** A whole number within the limits of its kind, or null. */
export function wholeNumber(value: unknown, kind: WholeKind = "whole"): number | null {
  const result = num(value);
  return result !== null && Number.isInteger(result) && result >= 0 && result <= LARGEST[kind]
    ? result
    : null;
}

/** Flag fields are hex strings that can be longer than 32 bits. */
export function hexBits(value: unknown): bigint | null {
  return typeof value === "string" && /^[0-9a-fA-F]{1,32}$/.test(value)
    ? BigInt(`0x${value}`)
    : null;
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
 * What a single value is, which decides what is kept of it:
 *   text    free text: its start
 *   word    a text that is only valid as a whole
 *   number  any number
 *   whole, uint16, uint32
 *           a whole number from 0 up to a limit
 *   bits    flags as hex digits
 *   tag     only whether it is all zeros matters: its start, without leading zeros
 *   id      always kept as a number
 */
export type Kind = "text" | "word" | "number" | WholeKind | "bits" | "tag" | "id";

const isBlank = (value: unknown) => typeof value === "string" && value.trim() === "";

/**
 * What to keep of a single value, so that the parser reads the same from it as
 * from the original. Only a text can lose its end. `lost` is true when it did,
 * or when there was a value that can't be right.
 */
export function keep(value: unknown, kind: Kind): { kept: unknown; lost: boolean } {
  if (kind === "id") return { kept: idNumber({ id: value }), lost: false };
  if (typeof value !== "string" && typeof value !== "number") return { kept: null, lost: false };
  const isLong = typeof value === "string" && value.length > MAX_KEPT_TEXT;
  switch (kind) {
    case "text": {
      if (!isLong) return { kept: value, lost: false };
      const clean = cleanText(value);
      return { kept: startOf(clean) || null, lost: clean.length > MAX_KEPT_TEXT };
    }
    case "word": {
      const lost = typeof value === "string" && cleanText(value).length > MAX_SHOWN_TEXT;
      if (lost) return { kept: null, lost };
      return { kept: isLong ? word(value) : value, lost };
    }
    case "tag":
      return { kept: isLong ? startOf(value.replace(/^0+/, "")) : value, lost: false };
    case "bits": {
      const wrong = typeof value === "string" && !isBlank(value) && hexBits(value) === null;
      return { kept: wrong || isLong ? null : value, lost: wrong || isLong };
    }
    case "number": {
      const number = num(value);
      if (isLong) return { kept: number, lost: number === null };
      return typeof value === "number" && number === null
        ? { kept: null, lost: true }
        : { kept: value, lost: false };
    }
    default: {
      const number = wholeNumber(value, kind);
      // Blank means that there is no value, not that it is wrong.
      if (number === null) return { kept: null, lost: isLong || !isBlank(value) };
      return { kept: isLong ? number : value, lost: false };
    }
  }
}

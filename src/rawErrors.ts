import { isObject, type JsonObject } from "./json.js";

// Only for `npm run check-printer -- --raw-errors`: what the printer sent about
// its errors, and the check that every text in that output has to pass. A text
// that isn't known to be harmless is replaced, never searched for secrets.

const RAW_FIELDS = [
  "gcode_state",
  "print_error",
  "mc_print_error_code",
  "err",
  "err2",
  "fail_reason",
  "hms",
] as const;

/** The fields that name the job and its file. They are kept only to recognize them. */
const NAME_FIELDS = ["subtask_name", "gcode_file"] as const;

const MAX_NAMES = 32;
const MAX_NAME_BYTES = 1024;

export interface RawErrors {
  /** The latest value of each raw field the printer has sent. */
  readonly fields: JsonObject;
  /** The job and file names seen while connected, the most recent first. */
  readonly names: readonly string[];
  /**
   * True once there may have been a name that isn't in `names`: too many, too long,
   * not a text, or in a message that was refused.
   */
  readonly namesLost: boolean;
  /** The printer's network address. */
  readonly address: string | undefined;
}

/** Adds what one status message says. It keeps parts of `print`, and never changes or refuses it. */
export function captureRawErrors(
  before: RawErrors | undefined,
  print: JsonObject,
  address: string | undefined,
): RawErrors {
  const fields: JsonObject = { ...before?.fields };
  for (const name of RAW_FIELDS) {
    if (Object.hasOwn(print, name)) fields[name] = print[name];
  }
  let names = [...(before?.names ?? [])];
  let namesLost = before?.namesLost ?? false;
  for (const field of NAME_FIELDS) {
    const value = Object.hasOwn(print, field) ? print[field] : null;
    if (value === null || value === "") continue;
    const name = typeof value === "number" ? String(value) : value;
    if (typeof name !== "string" || Buffer.byteLength(name) > MAX_NAME_BYTES) {
      namesLost = true;
      continue;
    }
    names = [name, ...names.filter((known) => known !== name)];
  }
  if (names.length > MAX_NAMES) namesLost = true;
  return { fields, names: names.slice(0, MAX_NAMES), namesLost, address };
}

/** For after a message that had to be refused: it may have named a job that we don't know of. */
export function noteUnreadNames(
  before: RawErrors | undefined,
  address: string | undefined,
): RawErrors {
  return { ...captureRawErrors(before, {}, address), namesLost: true };
}

export interface PrivateValues {
  accessCode: string;
  serial: string;
  /** The configured address, and the one it stands for. */
  addresses: readonly (string | undefined)[];
  names: readonly string[];
  /** Some names are not known, so only numbers can be shown. */
  namesLost: boolean;
}

const HEX_DIGITS = /^[0-9A-Fa-f]{0,32}$/;
const SHORT_WORD = /^[A-Za-z0-9_.:-]{1,24}$/;
const NUMERIC = /^-?\d*(\.\d+)?$/;
/** Anything written like a network address, whether we know it or not. */
const ADDRESSES = [
  /\d{1,3}([._:-]\d{1,3}){3}/, // IPv4
  /:.*:/, // IPv6, and MAC with colons
  /[0-9a-f]{2}([._-][0-9a-f]{2}){5}/i, // MAC
  /[0-9a-f]{4}(\.[0-9a-f]{4}){2}/i, // MAC in groups of four
  /^[0-9a-f]{12}$/i, // MAC without separators
];
/** Firmware versions, such as 01.04.20.00. No address is written with such zeros. */
const VERSION = /^0\d(\.\d\d){3}$/;
/** The fields of every error entry. Their names say nothing about anyone. */
const KNOWN_FIELDS: ReadonlySet<string> = new Set(["attr", "code"]);
/** Shorter private values, such as a job named "0", would hide too much else. */
const MIN_PRIVATE_LENGTH = 4;
const FILE_EXTENSIONS = /(\.(gcode|3mf|stl|step|stp|obj))+$/;

const normalize = (text: string) => text.normalize("NFKC").toLowerCase().trim();

/** A name as it is, without its folder, and without its extension. */
function formsOf(name: string): string[] {
  const whole = normalize(name);
  const file = whole.split(/[\\/]/).at(-1) ?? whole;
  return [whole, file, file.replace(FILE_EXTENSIONS, "")];
}

/** Every run of 4 letters and digits, without what separates them or a file extension. */
function runsOf(text: string): string[] {
  const letters = normalize(text)
    .replace(FILE_EXTENSIONS, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");
  const count = Math.max(0, letters.length - MIN_PRIVATE_LENGTH + 1);
  return Array.from({ length: count }, (_, at) => letters.slice(at, at + MIN_PRIVATE_LENGTH));
}

/** Gives the text itself if it can be shown, and otherwise a placeholder. */
export type ShowText = (text: string) => string;

export interface Checker {
  text: ShowText;
  /** The same for any JSON value. The result is always a JSON value too. */
  json: (value: unknown) => unknown;
}

export function makeChecker(values: PrivateValues): Checker {
  const longEnough = (form: string) => form.length >= MIN_PRIVATE_LENGTH;
  const settings = [values.accessCode, values.serial].map(normalize).filter(longEnough);
  const addresses = values.addresses.filter((address) => address !== undefined);
  const hidden = [
    ...settings,
    ...addresses.map(normalize),
    ...values.names.flatMap(formsOf),
  ].filter(longEnough);
  const withoutExtension = hidden.map((form) => form.replace(FILE_EXTENSIONS, ""));
  // Also in part: a value that is split over several texts could be put together again.
  const hiddenRuns = new Set(
    [values.accessCode, values.serial, ...addresses, ...values.names].flatMap(runsOf),
  );

  const canShow = (text: string) => {
    if (!(HEX_DIGITS.test(text) || SHORT_WORD.test(text))) return false;
    if (values.namesLost && !NUMERIC.test(text)) return false;
    if (ADDRESSES.some((shape) => shape.test(text)) && !VERSION.test(text)) return false;
    const normal = normalize(text);
    if (hidden.some((form) => normal.includes(form))) return false;
    if (longEnough(normal) && withoutExtension.some((form) => form.includes(normal))) return false;
    return !runsOf(text).some((run) => hiddenRuns.has(run));
  };
  const text: ShowText = (value) => (canShow(value) ? value : `[text, ${value.length} characters]`);

  /** Numbers are shown as sent, but the access code and the serial number never are. */
  const number = (value: number | RawJSON) => {
    const written = JSON.stringify(value).toLowerCase();
    return settings.some((form) => written.includes(form)) ? "[number, hidden]" : value;
  };

  const object = (value: JsonObject) => {
    const replaced = new Map<string, number>();
    // Two field names of the same length must not become one.
    const field = (name: string) => {
      if (KNOWN_FIELDS.has(name)) return name;
      const shown = text(name);
      if (shown === name) return name;
      const count = (replaced.get(shown) ?? 0) + 1;
      replaced.set(shown, count);
      return count === 1 ? shown : `${shown} (${count})`;
    };
    // Not by assignment: a field can be called __proto__.
    return Object.fromEntries(Object.entries(value).map(([name, v]) => [field(name), json(v)]));
  };

  const json = (value: unknown): unknown => {
    if (typeof value === "string") return text(value);
    if (typeof value === "number" || JSON.isRawJSON(value)) return number(value);
    if (Array.isArray(value)) return value.map(json);
    return isObject(value) ? object(value) : value;
  };
  return { text, json };
}

/** The raw fields as text: JSON, and what there is to say about it. */
export function describeRawErrors({ fields, namesLost }: RawErrors, check: Checker): string {
  const sent = RAW_FIELDS.filter((name) => Object.hasOwn(fields, name));
  const notSent = RAW_FIELDS.filter((name) => !Object.hasOwn(fields, name));
  const shown = Object.fromEntries(sent.map((name) => [name, check.json(fields[name])]));
  return [
    "Raw error fields from the printer (some texts are replaced):",
    JSON.stringify(shown, null, 2),
    ...(notSent.length > 0 ? [`Not sent: ${notSent.join(", ")}.`] : []),
    ...(namesLost
      ? [
          "Not every job or file name could be kept to check against, so every text that isn't a number is replaced.",
        ]
      : []),
  ].join("\n");
}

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
  /** True once there was a name that isn't in `names`: too many, too long, or not a text. */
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

const HEX_DIGITS = /^[0-9A-Fa-f]*$/;
const SHORT_WORD = /^[A-Za-z0-9_.:-]{1,24}$/;
const NUMERIC = /^-?\d*(\.\d+)?$/;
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
  const hidden = [
    ...settings,
    ...values.addresses.flatMap((address) => (address ? [normalize(address)] : [])),
    ...values.names.flatMap(formsOf),
  ].filter(longEnough);

  const canShow = (text: string) => {
    if (!(HEX_DIGITS.test(text) || SHORT_WORD.test(text))) return false;
    if (values.namesLost && !NUMERIC.test(text)) return false;
    const normal = normalize(text);
    return !hidden.some((form) => normal.includes(form));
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
    "Raw error fields, as the printer sent them (some texts are replaced):",
    JSON.stringify(shown, null, 2),
    ...(notSent.length > 0 ? [`Not sent: ${notSent.join(", ")}.`] : []),
    ...(namesLost
      ? [
          "Too many or too long job or file names to check against, so every text that isn't a number is replaced.",
        ]
      : []),
  ].join("\n");
}

import path from "node:path";
import type { JsonObject } from "./json.js";
import { cleanText } from "./values.js";

// Only for `npm run check-printer -- --raw-errors`: what the printer sent about
// its errors, exactly as it sent it, and the scrubber for that output.

const RAW_FIELDS = [
  "gcode_state",
  "print_error",
  "mc_print_error_code",
  "err",
  "err2",
  "fail_reason",
  "hms",
] as const;

/** The fields that name the job and its file. They are kept only to scrub them. */
const NAME_FIELDS = ["subtask_name", "gcode_file"] as const;

export interface RawErrors {
  /** The latest value of each raw field the printer has sent. */
  fields: JsonObject;
  /** Every job name, file name and printer address seen while connected. None may be shown. */
  hide: ReadonlySet<string>;
}

/** Adds what one status message says. `payload` is the message that `print` was read from. */
export function captureRawErrors(
  before: RawErrors | undefined,
  payload: string,
  print: JsonObject,
  address: string | undefined,
): RawErrors {
  // Keeps numbers as they were written: reading them could round them.
  const message = JSON.parse(payload, (_key, value, { source }) =>
    typeof value === "number" && source !== undefined ? JSON.rawJSON(source) : value,
  );
  const fields: JsonObject = { ...before?.fields };
  for (const name of RAW_FIELDS) {
    if (Object.hasOwn(print, name)) fields[name] = message.print[name];
  }
  const hide = new Set(before?.hide);
  if (address) hide.add(address);
  for (const name of NAME_FIELDS) {
    const value = Object.hasOwn(print, name) ? print[name] : undefined;
    if (typeof value === "string" || typeof value === "number") hide.add(String(value));
  }
  return { fields, hide };
}

/** Characters that could change how a terminal shows the text, written as in JSON. */
function escapeInvisible(json: string): string {
  return json.replace(/[^\P{C}\n]/gu, (character) =>
    character
      .split("")
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join(""),
  );
}

export function describeRawErrors({ fields }: RawErrors): string {
  const sent = Object.fromEntries(
    RAW_FIELDS.filter((name) => Object.hasOwn(fields, name)).map((name) => [name, fields[name]]),
  );
  const notSent = RAW_FIELDS.filter((name) => !Object.hasOwn(fields, name));
  return [
    "Raw error fields, as the printer sent them:",
    escapeInvisible(JSON.stringify(sent, null, 2)),
    ...(notSent.length > 0 ? [`Not sent: ${notSent.join(", ")}.`] : []),
  ].join("\n");
}

const FILE_EXTENSIONS = /(\.(gcode|3mf|stl|step|stp|obj))+$/i;
/** Shorter parts of a file name, such as "1", would hide too much else. */
const MIN_PART_LENGTH = 4;

/** The other ways a name can turn up: without its folder or extension, in a URL, or inside JSON. */
function formsOf(name: string): string[] {
  const file = path.posix.basename(name);
  const parts = [file, file.replace(FILE_EXTENSIONS, "")];
  return [name, ...parts.filter((part) => part.length >= MIN_PART_LENGTH)].flatMap((form) => [
    form,
    cleanText(form),
    // It throws on half a character, so that is replaced first.
    encodeURIComponent(form.toWellFormed()),
    escapeInvisible(JSON.stringify(form).slice(1, -1)),
  ]);
}

/** Lower case for plain letters only, so that every character keeps its place. */
const fold = (text: string) => text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

/**
 * Replaces each of these values, in upper or lower case, with "[hidden]". Values
 * that overlap are replaced together, so that no part of either is left.
 */
export function makeScrubber(values: Iterable<string>): (text: string) => string {
  const forms = new Set([...values].flatMap(formsOf).map(fold));
  return (text) => {
    const folded = fold(text);
    const found: [start: number, end: number][] = [];
    for (const form of forms) {
      if (!form.trim()) continue;
      for (let at = folded.indexOf(form); at >= 0; at = folded.indexOf(form, at + form.length)) {
        found.push([at, at + form.length]);
      }
    }
    found.sort(([a], [b]) => a - b);
    let result = "";
    let done = 0;
    for (const [start, end] of found) {
      if (start >= done) result += `${text.slice(done, start)}[hidden]`;
      done = Math.max(done, end);
    }
    return result + text.slice(done);
  };
}

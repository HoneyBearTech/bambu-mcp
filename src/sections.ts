import { PRINT_FIELDS, type RawPrint, slotsOf, UNIT_IDS } from "./fields.js";
import { isObject, type JsonObject } from "./json.js";
import { byId, goneFromAms, slotOccupied, unitExists } from "./trays.js";
import { wholeNumber } from "./values.js";

/**
 * Fields that say something about the printer. A message without any of them
 * (only `command`, `sequence_id`, `msg`, ids...) is no sign that the status we
 * hold is still right. An unknown field doesn't count either: the worst that
 * can happen is that the server asks the printer once more.
 */
const STATUS_FIELDS: ReadonlySet<string> = new Set([
  ...Object.keys(PRINT_FIELDS),
  // No tool reads these, but they do show that the printer is reporting its status.
  "ams_rfid_status",
  "ams_status",
  "big_fan1_speed",
  "big_fan2_speed",
  "cooling_fan_speed",
  "fan_gear",
  "gcode_file_prepare_percent",
  "heatbreak_fan_speed",
  "home_flag",
  "hw_switch_state",
  "ipcam",
  "lights_report",
  "mc_print_sub_stage",
  "print_type",
  "sdcard",
  "spd_mag",
  "stg",
  "wifi_signal",
]);

/** Fields about the message itself, at any level. */
const BOOKKEEPING = new Set(["command", "sequence_id", "msg", "reason", "result"]);

/** Is there an actual value in here, and not only empty objects and lists? */
function holdsValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(holdsValue);
  if (!isObject(value)) return value !== null && value !== undefined;
  return Object.entries(value).some(([name, child]) => !BOOKKEEPING.has(name) && holdsValue(child));
}

/** Whether a report says anything about the printer's status. */
export function hasStatus(report: JsonObject): boolean {
  return Object.entries(report).some(
    ([name, value]) => STATUS_FIELDS.has(name) && holdsValue(value),
  );
}

export type Section = "job status" | "error list" | "AMS" | "nozzles and tool head";

/** The top-level fields of the sections that can be cut short. */
export const SECTION_OF: ReadonlyMap<string, Section> = new Map<keyof RawPrint, Section>([
  ["hms", "error list"],
  ["print_error", "error list"],
  ["ams", "AMS"],
  ["vir_slot", "AMS"],
  ["vt_tray", "AMS"],
  ["device", "nozzles and tool head"],
]);

const isReported = (value: unknown) => typeof value === "string" || typeof value === "number";

function hasAms({ ams }: RawPrint): boolean {
  if (!Array.isArray(ams?.ams)) return false;
  // Every plugged-in unit must be there with its slots, not only the one that changed first.
  const units = byId(ams.ams);
  if (units.size !== ams.ams.length) return false;
  if ([...units.values()].some((unit) => !Array.isArray(unit.tray))) return false;
  return UNIT_IDS.every((id) => {
    const plugged = unitExists(ams.ams_exist_bits, id);
    if (plugged === false) return true;
    const trays = byId(units.get(id)?.tray);
    // Also every slot that is said to hold a spool.
    return (
      (plugged === null || units.has(id)) &&
      slotsOf(id).every((slot) => !slotOccupied(ams.tray_exist_bits, id, slot) || trays.has(slot))
    );
  });
}

/** The printer sent AMS data, but not all of it. */
export function isAmsPartial(print: JsonObject): boolean {
  const raw: RawPrint = print;
  return Array.isArray(raw.ams?.ams) && !hasAms(raw);
}

function hasNozzles({ device }: RawPrint): boolean {
  const extruder = device?.extruder;
  if (!Array.isArray(extruder?.info)) return false;
  // The low 4 bits of `state` count the nozzles. An H2D has two.
  const count = typeof extruder.state === "number" ? extruder.state & 0xf : 2;
  return extruder.info.filter((entry) => isObject(entry) && "temp" in entry).length >= count;
}

/** Not a string key, so nothing the printer sends can set or change it. */
const CUT_SHORT = Symbol("cut short");

export interface CutShort {
  /** Sections the size limits took something from, so there may be more than we hold. */
  sections: ReadonlySet<Section>;
  /** How many error entries the printer sent, when that was more than we keep. */
  errorsSent: number | null;
}

interface Cuts {
  /** What was lost and hasn't come again: see losses.ts. */
  paths: ReadonlySet<string>;
  errorsSent: number | null;
}

const NOTHING_CUT: Cuts = { paths: new Set(), errorsSent: null };

function cutsOf(print: JsonObject): Cuts {
  return (print as { [CUT_SHORT]?: Cuts })[CUT_SHORT] ?? NOTHING_CUT;
}

export function cutShort(print: JsonObject): CutShort {
  const { paths, errorsSent } = cutsOf(print);
  const sections = new Set<Section>();
  for (const [field, section] of SECTION_OF) {
    if ([...paths].some((path) => path.match(/^\w+/)?.[0] === field)) sections.add(section);
  }
  return { sections, errorsSent };
}

/** What was lost before, except from AMS units and spools that this update says are gone. */
export function stillLost(print: JsonObject, update: JsonObject): string[] {
  const { paths } = cutsOf(print);
  if (paths.size === 0) return [];
  const isGone = goneFromAms(update);
  return [...paths].filter((path) => {
    const [, unit, slot] = /^ams\.ams\[(\d+)\](?:\.tray\[(\d+)\])?/.exec(path) ?? [];
    return unit === undefined || !isGone(Number(unit), slot === undefined ? null : Number(slot));
  });
}

/** Remembers with a merged status what was lost from it. */
export function noteCuts(
  merged: JsonObject,
  update: JsonObject,
  paths: ReadonlySet<string>,
): JsonObject {
  const before = cutsOf(merged);
  const { [CUT_SHORT]: _, ...result } = merged as JsonObject & { [CUT_SHORT]?: Cuts };
  if (paths.size === 0) return result;
  const { hms } = merged;
  const sent = Array.isArray(update.hms) ? update.hms.length : null;
  const errorsSent =
    sent === null ? before.errorsSent : Array.isArray(hms) && sent > hms.length ? sent : null;
  return Object.assign(result, { [CUT_SHORT]: { paths, errorsSent } satisfies Cuts });
}

/**
 * For after a message that had to be refused. It may have held a new error, so the
 * errors we hold may not be all of them, until the printer has sent them again.
 */
export function noteUnreadErrors(print: JsonObject): JsonObject {
  return noteCuts(print, {}, new Set([...cutsOf(print).paths, "hms[]", "print_error"]));
}

/**
 * The parts the printer hasn't reported since we connected. The status is only
 * ever added to while connected, so what it holds is what has been received.
 */
export function missingSections(print: JsonObject): Section[] {
  const missing: Section[] = [];
  // A progress that can't be read is worth waiting for, just as one that hasn't come.
  if (!isReported(print.gcode_state) || wholeNumber(print.mc_percent) === null) {
    missing.push("job status");
  }
  if (!Array.isArray(print.hms)) missing.push("error list");
  if (!hasAms(print)) missing.push("AMS");
  if (!hasNozzles(print)) missing.push("nozzles and tool head");
  return missing;
}

/**
 * Sections worth waiting for: every full status carries them, on every model.
 * An AMS block or `device` block may never come.
 */
export function isComplete(print: JsonObject): boolean {
  const missing = missingSections(print);
  return !missing.includes("job status") && !missing.includes("error list");
}

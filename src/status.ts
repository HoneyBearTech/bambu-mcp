import {
  isExternalSpoolId,
  isSlotId,
  isUnitId,
  type RawInfo,
  type RawPrint,
  type RawTray,
} from "./fields.js";
import { isObject, type JsonObject } from "./json.js";
import type { ShowText } from "./rawErrors.js";
import { cutShort } from "./sections.js";
import { STAGES } from "./stages.js";
import { hasSpool, hexBit, unitExists } from "./trays.js";
import { UNPUBLISHED_HEALTH_ALERTS, UNPUBLISHED_PRINT_ERRORS } from "./unpublishedCodes.js";
import { cleanText, hexBits, idNumber, MAX_SHOWN_TEXT, num, wholeNumber, word } from "./values.js";

// Turns the printer's raw report into plain fields. Every raw field is treated
// as optional and untrusted: anything missing or odd becomes null.

export type Side = "right" | "left";

export interface Temperature {
  currentC: number;
  /** 0 means the heater is off. Null when the printer doesn't report a target. */
  targetC: number | null;
}

/** Text from the printer (job and filament names), without control characters and cut to a sane length. */
function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = cleanText(value).slice(0, MAX_SHOWN_TEXT).trim();
  return clean || null;
}

/** The entries of a list that really are objects. */
function objects<Entry>(list: readonly Entry[] | undefined): Entry[] {
  return Array.isArray(list) ? (list as Entry[]).filter((entry) => isObject(entry)) : [];
}

/** The H2D packs two temperatures into one number: low 16 bits current, high 16 bits target. */
export function unpackTemperature(value: unknown): Temperature | null {
  const packed = wholeNumber(value, "uint32");
  if (packed === null) return null;
  return { currentC: packed & 0xffff, targetC: packed >>> 16 };
}

function plainTemperature(current: unknown, target: unknown): Temperature | null {
  const currentC = num(current);
  return currentC === null ? null : { currentC, targetC: num(target) };
}

const SIDES: Record<number, Side> = { 0: "right", 1: "left" };

export interface FilamentSource {
  /** The AMS unit's id, or 254/255 for an external spool. */
  unitId: number;
  /** Counted from 1, as on the printer's screen. Null for an external spool. */
  slot: number | null;
  name: string;
}

function unitName(id: number): string {
  if (id === 255) return "External spool (right)";
  if (id === 254) return "External spool (left)";
  return id >= 128 ? `AMS HT ${id - 127}` : `AMS ${id + 1}`;
}

/** Where a nozzle's filament comes from: unit id in the high byte, slot in the low byte (255 = none). */
function filamentSource(value: unknown): FilamentSource | null {
  const packed = wholeNumber(value, "uint16");
  if (packed === null || (packed & 0xff) === 0xff) return null;
  const unitId = packed >> 8;
  const external = unitId >= 254;
  const slot = external ? null : (packed & 0xff) + 1;
  return { unitId, slot, name: unitName(unitId) + (slot === null ? "" : `, slot ${slot}`) };
}

export interface Nozzle {
  side: Side;
  temperature: Temperature | null;
  diameterMm: number | null;
  type: string | null;
  active: boolean | null;
  filamentFrom: FilamentSource | null;
}

function parseNozzles(print: RawPrint): Nozzle[] {
  const hotends = objects(print.device?.nozzle?.info);
  const state = wholeNumber(print.device?.extruder?.state);
  // Bits 4-7: the nozzle in use. Anything but 0 or 1 means it is switching right now.
  const activeId = state === null ? null : (state >> 4) & 0xf;

  const nozzles: Nozzle[] = [];
  for (const extruder of objects(print.device?.extruder?.info)) {
    const id = idNumber(extruder);
    const side = id === null ? undefined : SIDES[id];
    if (id === null || !side || nozzles.some((nozzle) => nozzle.side === side)) continue;
    const hotend = hotends.find((entry) => idNumber(entry) === id);
    nozzles.push({
      side,
      temperature: unpackTemperature(extruder.temp),
      diameterMm: num(hotend?.diameter),
      type: word(hotend?.type),
      active: activeId !== null && activeId in SIDES ? activeId === id : null,
      filamentFrom: filamentSource(extruder.snow),
    });
  }
  if (nozzles.length > 0) return nozzles;

  // Older reports describe a single nozzle in separate fields.
  const temperature = plainTemperature(print.nozzle_temper, print.nozzle_target_temper);
  if (!temperature) return [];
  return [
    {
      side: "right",
      temperature,
      diameterMm: num(print.nozzle_diameter),
      type: word(print.nozzle_type),
      active: null,
      filamentFrom: null,
    },
  ];
}

const STATES: Record<string, string> = {
  IDLE: "idle",
  PREPARE: "preparing",
  SLICING: "slicing",
  RUNNING: "printing",
  PAUSE: "paused",
  FINISH: "finished",
  FAILED: "failed",
};

const SPEEDS: Record<number, string> = { 1: "silent", 2: "standard", 3: "sport", 4: "ludicrous" };

function parseToolHead(print: RawPrint, show: ShowText): string | null {
  const tool = print.device?.ext_tool;
  if (!isObject(tool)) return null;
  const type = word(tool.type);
  const mounted = wholeNumber(tool.mount);
  if (mounted === 0 || (mounted === null && tool.type === "")) return "standard print head";
  if (type?.startsWith("LB")) return `laser (${show(type)})`;
  if (type?.startsWith("CP")) return `cutter (${show(type)})`;
  return type ? `unknown tool (${show(type)})` : null;
}

/** What the printer is doing within the job, such as leveling the bed or changing filament. */
function parseStage(print: RawPrint): string | null {
  // Newer firmware has `stage._id` in place of `stg_cur`.
  const id = wholeNumber(print.stage?._id, "state") ?? wholeNumber(print.stg_cur, "state");
  if (id === null) {
    // A coarser field, whose numbers have no published meaning.
    const coarse = wholeNumber(print.mc_print_stage, "state");
    return coarse === null ? null : `unknown (mc_print_stage ${coarse})`;
  }
  const state = word(print.gcode_state)?.toUpperCase();
  // 0 means "printing", but is also what stays behind between jobs; a failed job keeps its last stage.
  const idle = state === "FAILED" || (id === 0 && (state === "IDLE" || state === "FINISH"));
  return idle ? "idle" : (STAGES[id] ?? `unknown (stage ${id})`);
}

export interface PrinterStatus {
  state: string | null;
  stage: string | null;
  jobName: string | null;
  progressPercent: number | null;
  layer: number | null;
  totalLayers: number | null;
  minutesLeft: number | null;
  speed: string | null;
  nozzles: Nozzle[];
  bed: Temperature | null;
  chamber: Temperature | null;
  door: "open" | "closed" | null;
  toolHead: string | null;
}

/**
 * `show` gets every text from the printer before it becomes part of an answer,
 * except the job name.
 */
export function parseStatus(report: JsonObject, show: ShowText = (text) => text): PrinterStatus {
  const print: RawPrint = report;
  const state = word(print.gcode_state);
  const speed = wholeNumber(print.spd_lvl);
  const doorOpen = hexBit(print.stat, 23);
  return {
    state: state && (STATES[state.toUpperCase()] ?? show(state.toLowerCase())),
    stage: parseStage(print),
    jobName: text(print.subtask_name) ?? text(print.gcode_file),
    progressPercent: wholeNumber(print.mc_percent),
    layer: wholeNumber(print.layer_num),
    totalLayers: wholeNumber(print.total_layer_num),
    minutesLeft: wholeNumber(print.mc_remaining_time),
    speed: speed === null ? null : (SPEEDS[speed] ?? `unknown (${speed})`),
    nozzles: parseNozzles(print),
    bed:
      unpackTemperature(print.device?.bed?.info?.temp) ??
      plainTemperature(print.bed_temper, print.bed_target_temper),
    chamber:
      unpackTemperature(print.device?.ctc?.info?.temp) ??
      plainTemperature(print.chamber_temper, undefined),
    door: doorOpen === null ? null : doorOpen ? "open" : "closed",
    toolHead: parseToolHead(print, show),
  };
}

export interface Spool {
  /** Null when the slot has a spool the printer couldn't identify. */
  type: string | null;
  name: string | null;
  /** #RRGGBBAA, where #00000000 is clear filament. */
  color: string | null;
  /** Only known for spools with a Bambu tag. */
  remainingPercent: number | null;
}

export interface AmsSlot {
  slot: number;
  empty: boolean;
  spool: Spool | null;
}

export interface AmsUnit {
  id: number;
  name: string;
  model: string;
  feedsNozzle: Side | "either" | null;
  /** The printer's own scale: 1 (wet) to 5 (dry). */
  humidityLevel: number | null;
  humidityPercent: number | null;
  temperatureC: number | null;
  slots: AmsSlot[];
}

export interface AmsStatus {
  /** False when the printer sent no AMS data at all, which is not the same as having no AMS. */
  reported: boolean;
  units: AmsUnit[];
  externalSpools: { id: number; feedsNozzle: Side; empty: boolean; spool: Spool | null }[];
  nozzles: { side: Side; filamentFrom: FilamentSource | null }[];
}

const AMS_MODELS: Record<number, string> = { 1: "AMS", 2: "AMS lite", 3: "AMS 2 Pro", 4: "AMS HT" };

function parseSpool(tray: RawTray): Spool | null {
  const color = word(tray.tray_color);
  const remaining = wholeNumber(tray.remain, "state");
  const type = text(tray.tray_type);
  const name = text(tray.tray_sub_brands);
  // All zeros is clear filament, but also what a holder without a spool reports.
  const hasColor =
    color !== null && /^[0-9a-fA-F]{8}$/.test(color) && (type || name || !/^0+$/.test(color));
  const spool: Spool = {
    type,
    name,
    color: hasColor ? `#${color.toUpperCase()}` : null,
    remainingPercent:
      remaining !== null && remaining >= 0 && remaining <= 100 && hasTag(tray) ? remaining : null,
  };
  return spool.type || spool.name || spool.color ? spool : null;
}

/** Without a Bambu tag on the spool, the amount left is always reported as 0. */
function hasTag(tray: RawTray): boolean {
  return typeof tray.tag_uid !== "string" || !/^0*$/.test(tray.tag_uid);
}

type RawUnit = NonNullable<NonNullable<RawPrint["ams"]>["ams"]>[number];

function parseUnit(unit: RawUnit, id: number, trayBits: unknown): AmsUnit {
  const info = hexBits(
    typeof unit.info === "number" ? wholeNumber(unit.info)?.toString(16) : unit.info,
  );
  const modelCode = info === null ? null : Number(info & 0xfn);
  // Bits 8-11: which nozzle this unit feeds; 14 means a switch can send it to either.
  const nozzle = info === null ? null : Number((info >> 8n) & 0xfn);

  const slots: AmsSlot[] = [];
  for (const tray of objects(unit.tray)) {
    const slot = idNumber(tray);
    if (slot === null || !isSlotId(slot, id)) continue;
    const spool = parseSpool(tray);
    const present = hasSpool(tray, trayBits, id, slot);
    slots.push({ slot: slot + 1, empty: !present, spool: present ? spool : null });
  }
  return {
    id,
    name: unitName(id),
    model: (modelCode !== null && AMS_MODELS[modelCode]) || (id >= 128 ? "AMS HT" : "unknown"),
    feedsNozzle: nozzle === null ? null : nozzle === 14 ? "either" : (SIDES[nozzle] ?? null),
    humidityLevel: wholeNumber(unit.humidity),
    humidityPercent: wholeNumber(unit.humidity_raw),
    temperatureC: num(unit.temp),
    slots,
  };
}

export function parseAms(report: JsonObject): AmsStatus {
  const print: RawPrint = report;
  const units: AmsUnit[] = [];
  for (const unit of objects(print.ams?.ams)) {
    const id = idNumber(unit);
    if (id === null || !isUnitId(id, null)) continue;
    if (unitExists(print.ams?.ams_exist_bits, id) === false) continue;
    units.push(parseUnit(unit, id, print.ams?.tray_exist_bits));
  }

  const slots = objects(print.vir_slot);
  const externals = slots.length > 0 ? slots : objects(print.vt_tray ? [print.vt_tray] : []);
  const externalSpools: AmsStatus["externalSpools"] = [];
  for (const tray of externals) {
    const id = idNumber(tray);
    if (id === null || !isExternalSpoolId(id, null)) continue;
    const spool = parseSpool(tray);
    externalSpools.push({
      id,
      feedsNozzle: id === 255 ? "right" : "left",
      empty: spool === null,
      spool,
    });
  }
  return {
    reported: Array.isArray(print.ams?.ams),
    units,
    externalSpools,
    nozzles: parseNozzles(print).map(({ side, filamentFrom }) => ({ side, filamentFrom })),
  };
}

export interface PrinterInfo {
  model: string | null;
  firmware: string | null;
  /** Null when the printer doesn't say. */
  developerMode: boolean | null;
}

export function parseInfo(report: JsonObject, reply: JsonObject | undefined): PrinterInfo {
  const print: RawPrint = report;
  const info: RawInfo | undefined = reply;
  const main = objects(info?.module).find((module) => word(module.name) === "ota");
  // Bit 29 set: the printer only obeys signed commands, so Developer Mode is off.
  const mustBeSigned = hexBit(print.fun, 29);
  return {
    model: text(main?.product_name),
    firmware: word(main?.sw_ver),
    developerMode: mustBeSigned === null ? null : !mustBeSigned,
  };
}

export interface PrinterFault {
  code: string;
  kind: "health alert" | "print error";
  severity: string | null;
  link: string;
}

/** Bambu's list of print error codes: these have no page of their own. */
export const PRINT_ERROR_LIST_URL = "https://wiki.bambulab.com/en/hms/error-code";
/** The first characters of every H2D's serial number. Bambu's site uses them to pick the model's page. */
const H2D_MODEL_PREFIX = "094";

const SEVERITIES: Record<number, string> = { 1: "fatal", 2: "serious", 3: "common", 4: "info" };

function hex(value: number): string {
  return value.toString(16).toUpperCase().padStart(8, "0");
}

const code32 = (value: unknown) => wholeNumber(value, "uint32");

function groupsOfFour(code: string): string {
  return code.replace(/(.{4})(?=.)/g, "$1-");
}

/** Bambu's own redirect to the page about a health alert (or to the overview, if it has no page). */
export function healthAlertUrl(code: string): string {
  const url = new URL("https://e.bambulab.com/index.php");
  url.searchParams.set("e", code.replaceAll("-", ""));
  url.searchParams.set("d", H2D_MODEL_PREFIX);
  url.searchParams.set("s", "device_hms");
  url.searchParams.set("lang", "en");
  return url.href;
}

/** An alert on the list of codes without a message. Two of those end in 0000-0000. */
function isUnpublishedAlert(attr: number | null, code: number | null): boolean {
  if (attr === null || code === null) return false;
  return UNPUBLISHED_HEALTH_ALERTS.has(groupsOfFour(hex(attr) + hex(code)));
}

/** Every error the printer sent, also those it doesn't show itself: see readErrors. */
export function parseErrors(report: JsonObject): PrinterFault[] {
  const print: RawPrint = report;
  const errors: PrinterFault[] = [];
  const printError = code32(print.print_error);
  if (printError) {
    errors.push({
      code: groupsOfFour(hex(printError)),
      kind: "print error",
      severity: null,
      link: PRINT_ERROR_LIST_URL,
    });
  }
  for (const alert of objects(print.hms)) {
    const attr = code32(alert.attr);
    const code = code32(alert.code);
    if (attr === null || code === null) continue;
    // Half an alert, unless it is known to look like that.
    if ((attr === 0 || code === 0) && !isUnpublishedAlert(attr, code)) continue;
    const full = groupsOfFour(hex(attr) + hex(code));
    errors.push({
      code: full,
      kind: "health alert",
      severity: SEVERITIES[code >>> 16] ?? "unknown",
      link: healthAlertUrl(full),
    });
  }
  return errors;
}

/** A code without a published message. The printer keeps some of these in its report but not on its screen. */
function isNotShown({ code, kind }: PrinterFault): boolean {
  return (kind === "print error" ? UNPUBLISHED_PRINT_ERRORS : UNPUBLISHED_HEALTH_ALERTS).has(code);
}

export interface ErrorReport {
  /** The active errors. Whether there are any is judged by these alone. */
  faults: PrinterFault[];
  /** Errors the printer sent but doesn't show, because their code has no published message. */
  notShown: PrinterFault[];
  /** False until the printer has sent its error list: no faults then means nothing. */
  listReported: boolean;
  /** True when something was left out or can't be read, so there may be more faults than these. */
  truncated: boolean;
  /** How many entries the printer's list had, when that was more than we keep. */
  entriesSent: number | null;
}

/** Something in the error fields that is no valid code, and so may stand for an error. */
function hasUnreadableError({ print_error, hms }: RawPrint): boolean {
  if (print_error !== undefined && code32(print_error) === null) return true;
  return (
    Array.isArray(hms) &&
    (hms as NonNullable<RawPrint["hms"]>).some((alert) => {
      const attr = code32(alert?.attr);
      const code = code32(alert?.code);
      if (isUnpublishedAlert(attr, code)) return false;
      // Both 0 is an empty entry. Only one of them is half an alert.
      return attr === null || code === null || (attr === 0) !== (code === 0);
    })
  );
}

export function readErrors(print: JsonObject): ErrorReport {
  const { sections, errorsSent } = cutShort(print);
  const errors = parseErrors(print);
  return {
    faults: errors.filter((error) => !isNotShown(error)),
    notShown: errors.filter(isNotShown),
    listReported: Array.isArray(print.hms),
    truncated: sections.has("error list") || hasUnreadableError(print),
    entriesSent: errorsSent,
  };
}

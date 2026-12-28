import { isObject, type JsonObject, saysNoSpool } from "./merge.js";
import { STAGES } from "./stages.js";

// Turns the printer's raw report into plain fields. Every raw field is treated
// as optional and untrusted: anything missing or odd becomes null.

export type Side = "right" | "left";

export interface Temperature {
  currentC: number;
  /** 0 means the heater is off. Null when the printer doesn't report a target. */
  targetC: number | null;
}

const MAX_TEXT_LENGTH = 200;

function num(value: unknown): number | null {
  if (typeof value === "string" && value.trim() === "") return null;
  if (typeof value !== "number" && typeof value !== "string") return null;
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
}

function whole(value: unknown): number | null {
  const result = num(value);
  return result !== null && Number.isSafeInteger(result) && result >= 0 ? result : null;
}

/** Text from the printer (job and filament names), without control characters and cut to a sane length. */
function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = value
    .replace(/\p{C}+/gu, " ")
    .trim()
    .slice(0, MAX_TEXT_LENGTH);
  return clean || null;
}

/** Flag fields are hex strings that can be longer than 32 bits. */
function hexBits(value: unknown): bigint | null {
  return typeof value === "string" && /^[0-9a-fA-F]{1,32}$/.test(value)
    ? BigInt(`0x${value}`)
    : null;
}

function hexBit(value: unknown, bit: number): boolean | null {
  const bits = hexBits(value);
  return bits === null ? null : ((bits >> BigInt(bit)) & 1n) === 1n;
}

function at(source: unknown, ...path: string[]): unknown {
  let value = source;
  for (const key of path) value = isObject(value) ? value[key] : undefined;
  return value;
}

function objects(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

/** The H2D packs two temperatures into one number: low 16 bits current, high 16 bits target. */
export function unpackTemperature(value: unknown): Temperature | null {
  const packed = whole(value);
  if (packed === null || packed > 0xffffffff) return null;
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
  const packed = whole(value);
  if (packed === null || packed > 0xffff || (packed & 0xff) === 0xff) return null;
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

function parseNozzles(print: JsonObject): Nozzle[] {
  const hotends = objects(at(print, "device", "nozzle", "info"));
  const state = whole(at(print, "device", "extruder", "state"));
  // Bits 4-7: the nozzle in use. Anything but 0 or 1 means it is switching right now.
  const activeId = state === null ? null : (state >> 4) & 0xf;

  const nozzles: Nozzle[] = [];
  for (const extruder of objects(at(print, "device", "extruder", "info"))) {
    const id = whole(extruder.id);
    const side = id === null ? undefined : SIDES[id];
    if (id === null || !side || nozzles.some((nozzle) => nozzle.side === side)) continue;
    const hotend = hotends.find((entry) => whole(entry.id) === id);
    nozzles.push({
      side,
      temperature: unpackTemperature(extruder.temp),
      diameterMm: num(hotend?.diameter),
      type: text(hotend?.type),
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
      type: text(print.nozzle_type),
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

function parseToolHead(print: JsonObject): string | null {
  const tool = at(print, "device", "ext_tool");
  if (!isObject(tool)) return null;
  const type = text(tool.type);
  const mounted = whole(tool.mount);
  if (mounted === 0 || (mounted === null && tool.type === "")) return "standard print head";
  if (type?.startsWith("LB")) return `laser (${type})`;
  if (type?.startsWith("CP")) return `cutter (${type})`;
  return type ? `unknown tool (${type})` : null;
}

/** What the printer is doing within the job, such as leveling the bed or changing filament. */
function parseStage(print: JsonObject): string | null {
  // Newer firmware has `stage._id` in place of `stg_cur`.
  const id = num(at(print, "stage", "_id")) ?? num(print.stg_cur);
  if (id === null) {
    // A coarser field, whose numbers have no published meaning.
    const coarse = num(print.mc_print_stage);
    return coarse === null ? null : `unknown (mc_print_stage ${coarse})`;
  }
  const state = text(print.gcode_state)?.toUpperCase();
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

export function parseStatus(print: JsonObject): PrinterStatus {
  const state = text(print.gcode_state);
  const speed = whole(print.spd_lvl);
  const doorOpen = hexBit(print.stat, 23);
  return {
    state: state && (STATES[state.toUpperCase()] ?? state.toLowerCase()),
    stage: parseStage(print),
    jobName: text(print.subtask_name) ?? text(print.gcode_file),
    progressPercent: whole(print.mc_percent),
    layer: whole(print.layer_num),
    totalLayers: whole(print.total_layer_num),
    minutesLeft: whole(print.mc_remaining_time),
    speed: speed === null ? null : (SPEEDS[speed] ?? `unknown (${speed})`),
    nozzles: parseNozzles(print),
    bed:
      unpackTemperature(at(print, "device", "bed", "info", "temp")) ??
      plainTemperature(print.bed_temper, print.bed_target_temper),
    chamber:
      unpackTemperature(at(print, "device", "ctc", "info", "temp")) ??
      plainTemperature(print.chamber_temper, undefined),
    door: doorOpen === null ? null : doorOpen ? "open" : "closed",
    toolHead: parseToolHead(print),
  };
}

export interface Spool {
  /** Null when the slot has a spool the printer couldn't identify. */
  type: string | null;
  name: string | null;
  /** #RRGGBBAA */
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

function parseSpool(tray: JsonObject): Spool | null {
  const color = text(tray.tray_color);
  const remaining = num(tray.remain);
  const spool: Spool = {
    type: text(tray.tray_type),
    name: text(tray.tray_sub_brands),
    color:
      color && /^[0-9a-fA-F]{8}$/.test(color) && !/^0+$/.test(color)
        ? `#${color.toUpperCase()}`
        : null,
    remainingPercent:
      remaining !== null && remaining >= 0 && remaining <= 100 && hasTag(tray) ? remaining : null,
  };
  return spool.type || spool.name || spool.color ? spool : null;
}

/** Without a Bambu tag on the spool, the amount left is always reported as 0. */
function hasTag(tray: JsonObject): boolean {
  return typeof tray.tag_uid !== "string" || !/^0*$/.test(tray.tag_uid);
}

function parseUnit(unit: JsonObject, id: number, trayBits: unknown): AmsUnit {
  const info = hexBits(typeof unit.info === "number" ? unit.info.toString(16) : unit.info);
  const modelCode = info === null ? null : Number(info & 0xfn);
  // Bits 8-11: which nozzle this unit feeds; 14 means a switch can send it to either.
  const nozzle = info === null ? null : Number((info >> 8n) & 0xfn);
  const firstBit = id >= 128 ? 16 + (id - 128) : id * 4;

  const slots: AmsSlot[] = [];
  for (const tray of objects(unit.tray)) {
    const slot = whole(tray.id);
    if (slot === null || slot > 3) continue;
    const spool = parseSpool(tray);
    const present = !saysNoSpool(tray) && (hexBit(trayBits, firstBit + slot) ?? spool !== null);
    slots.push({ slot: slot + 1, empty: !present, spool: present ? spool : null });
  }
  return {
    id,
    name: unitName(id),
    model: (modelCode !== null && AMS_MODELS[modelCode]) || (id >= 128 ? "AMS HT" : "unknown"),
    feedsNozzle: nozzle === null ? null : nozzle === 14 ? "either" : (SIDES[nozzle] ?? null),
    humidityLevel: whole(unit.humidity),
    humidityPercent: whole(unit.humidity_raw),
    temperatureC: num(unit.temp),
    slots,
  };
}

export function parseAms(print: JsonObject): AmsStatus {
  const units: AmsUnit[] = [];
  for (const unit of objects(at(print, "ams", "ams"))) {
    const id = whole(unit.id);
    if (id === null || id > 253) continue;
    // Bits 0-3 are AMS units 0-3, bits 4-11 AMS HT units 128-135. A cleared bit is an unplugged unit.
    const existBit = id >= 128 ? 4 + (id - 128) : id;
    if (hexBit(at(print, "ams", "ams_exist_bits"), existBit) === false) continue;
    units.push(parseUnit(unit, id, at(print, "ams", "tray_exist_bits")));
  }

  const slots = objects(print.vir_slot);
  const externals = slots.length > 0 ? slots : objects([print.vt_tray]);
  const externalSpools: AmsStatus["externalSpools"] = [];
  for (const tray of externals) {
    const id = whole(tray.id);
    if (id !== 254 && id !== 255) continue;
    const spool = parseSpool(tray);
    externalSpools.push({
      id,
      feedsNozzle: id === 255 ? "right" : "left",
      empty: spool === null,
      spool,
    });
  }
  return {
    reported: Array.isArray(at(print, "ams", "ams")),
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

export function parseInfo(print: JsonObject, info: JsonObject | undefined): PrinterInfo {
  const main = objects(info?.module).find((module) => module.name === "ota");
  // Bit 29 set: the printer only obeys signed commands, so Developer Mode is off.
  const mustBeSigned = hexBit(print.fun, 29);
  return {
    model: text(main?.product_name),
    firmware: text(main?.sw_ver),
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

function uint32(value: unknown): number | null {
  const result = whole(value);
  return result !== null && result <= 0xffffffff ? result : null;
}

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

export function parseErrors(print: JsonObject): PrinterFault[] {
  const errors: PrinterFault[] = [];
  const printError = uint32(print.print_error);
  if (printError) {
    errors.push({
      code: groupsOfFour(hex(printError)),
      kind: "print error",
      severity: null,
      link: PRINT_ERROR_LIST_URL,
    });
  }
  for (const alert of objects(print.hms)) {
    const attr = uint32(alert.attr);
    const code = uint32(alert.code);
    if (!attr || !code) continue;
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

import { isObject, type JsonObject } from "./json.js";
import { unitExists } from "./trays.js";

/**
 * Fields that say something about the printer. A message without any of them
 * (only `command`, `sequence_id`, `msg`, ids...) is no sign that the status we
 * hold is still right. An unknown field doesn't count either: the worst that
 * can happen is that the server asks the printer once more.
 */
export const STATUS_FIELDS: ReadonlySet<string> = new Set([
  "ams",
  "ams_rfid_status",
  "ams_status",
  "bed_target_temper",
  "bed_temper",
  "big_fan1_speed",
  "big_fan2_speed",
  "chamber_temper",
  "cooling_fan_speed",
  "device",
  "fan_gear",
  "fun",
  "gcode_file",
  "gcode_file_prepare_percent",
  "gcode_state",
  "heatbreak_fan_speed",
  "hms",
  "home_flag",
  "hw_switch_state",
  "ipcam",
  "layer_num",
  "lights_report",
  "mc_percent",
  "mc_print_stage",
  "mc_print_sub_stage",
  "mc_remaining_time",
  "nozzle_diameter",
  "nozzle_target_temper",
  "nozzle_temper",
  "nozzle_type",
  "print_error",
  "print_type",
  "sdcard",
  "spd_lvl",
  "spd_mag",
  "stage",
  "stat",
  "stg",
  "stg_cur",
  "subtask_name",
  "total_layer_num",
  "vir_slot",
  "vt_tray",
  "wifi_signal",
]);

export function hasStatus(report: JsonObject): boolean {
  return Object.entries(report).some(([name, value]) => {
    if (!STATUS_FIELDS.has(name) || value === null) return false;
    return !isObject(value) || Object.keys(value).length > 0;
  });
}

export type Section = "job status" | "error list" | "AMS" | "nozzles and tool head";

const isReported = (value: unknown) => typeof value === "string" || typeof value === "number";

function hasAms({ ams }: JsonObject): boolean {
  if (!isObject(ams) || !Array.isArray(ams.ams)) return false;
  // Every plugged-in unit must be there with its slots, not only the one that changed first.
  const complete = new Set(
    ams.ams.filter((unit) => isObject(unit) && Array.isArray(unit.tray)).map((unit) => +unit.id),
  );
  const possible = [0, 1, 2, 3, ...Array.from({ length: 8 }, (_, index) => 128 + index)];
  return (
    complete.size === ams.ams.length &&
    possible.every((id) => !unitExists(ams.ams_exist_bits, id) || complete.has(id))
  );
}

function hasNozzles({ device }: JsonObject): boolean {
  const extruder = isObject(device) ? device.extruder : undefined;
  if (!isObject(extruder) || !Array.isArray(extruder.info)) return false;
  // The low 4 bits of `state` count the nozzles. An H2D has two.
  const count = typeof extruder.state === "number" ? extruder.state & 0xf : 2;
  return extruder.info.filter((entry) => isObject(entry) && "temp" in entry).length >= count;
}

/**
 * The parts the printer hasn't reported since we connected. The status is only
 * ever added to while connected, so what it holds is what has been received.
 */
export function missingSections(print: JsonObject): Section[] {
  const missing: Section[] = [];
  if (!isReported(print.gcode_state) || !isReported(print.mc_percent)) missing.push("job status");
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

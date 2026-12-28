import type { PrinterSnapshot } from "./connection.js";
import {
  parseAms,
  parseErrors,
  parseInfo,
  parseStatus,
  type Spool,
  type Temperature,
} from "./status.js";

const UNKNOWN = "not reported";

function temperature(value: Temperature | null): string {
  if (!value) return UNKNOWN;
  if (value.targetC === null) return `${value.currentC} °C`;
  return `${value.currentC} °C (${value.targetC === 0 ? "heater off" : `target ${value.targetC} °C`})`;
}

function spool(value: Spool | null, empty: boolean): string {
  if (empty) return "empty";
  if (!value) return "unidentified spool";
  const left = value.remainingPercent === null ? null : `${value.remainingPercent}% left`;
  return [value.name ?? value.type ?? "unknown filament", value.color, left]
    .filter(Boolean)
    .join(", ");
}

/** The short text `npm run check-printer` prints. */
export function summarize({ print, info, complete }: PrinterSnapshot): string {
  const about = parseInfo(print, info);
  const status = parseStatus(print);
  const ams = parseAms(print);
  const errors = parseErrors(print);
  const developerMode = about.developerMode === null ? UNKNOWN : about.developerMode ? "on" : "off";

  const lines = [
    `Model:          ${about.model ?? UNKNOWN}`,
    `Firmware:       ${about.firmware ?? UNKNOWN}`,
    `Developer Mode: ${developerMode}`,
    `State:          ${status.state ?? UNKNOWN}`,
    `Stage:          ${status.stage ?? UNKNOWN}`,
    `Job:            ${status.jobName ?? "none"}`,
    `Progress:       ${status.progressPercent ?? "?"}%, layer ${status.layer ?? "?"} of ${status.totalLayers ?? "?"}, ${status.minutesLeft ?? "?"} min left`,
    ...status.nozzles.map(
      (nozzle) => `${`Nozzle (${nozzle.side}):`.padEnd(16)}${temperature(nozzle.temperature)}`,
    ),
    `Bed:            ${temperature(status.bed)}`,
    `Chamber:        ${temperature(status.chamber)}`,
    `Door:           ${status.door ?? UNKNOWN}`,
    `Tool head:      ${status.toolHead ?? UNKNOWN}`,
    ...(ams.reported ? [] : ["AMS:            not reported"]),
    ...ams.units.flatMap((unit) => [
      `${unit.name} (${unit.model}), feeds nozzle: ${unit.feedsNozzle ?? UNKNOWN}`,
      ...unit.slots.map((slot) => `  Slot ${slot.slot}: ${spool(slot.spool, slot.empty)}`),
    ]),
    ...ams.externalSpools.map(
      (external) =>
        `External spool (${external.feedsNozzle}): ${spool(external.spool, external.empty)}`,
    ),
    errors.length === 0 ? "Errors:         none" : "Errors:",
    ...errors.map((error) => `  ${error.code} (${error.severity ?? error.kind}): ${error.link}`),
  ];
  if (!complete) lines.push("Note: the printer sent only part of its status in time.");
  return lines.join("\n");
}

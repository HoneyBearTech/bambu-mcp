import type { PrinterSnapshot } from "./connection.js";
import type { ShowText } from "./rawErrors.js";
import { cutShort } from "./sections.js";
import {
  parseAms,
  parseInfo,
  parseStatus,
  readErrors,
  type Spool,
  STATES,
  type Temperature,
} from "./status.js";

const UNKNOWN = "not reported";
const MAX_ERRORS = 20;
const H2D = "Bambu Lab H2D";

function temperature(value: Temperature | null): string {
  if (!value) return UNKNOWN;
  if (value.targetC === null) return `${value.currentC} °C`;
  return `${value.currentC} °C (${value.targetC === 0 ? "heater off" : `target ${value.targetC} °C`})`;
}

function spool(value: Spool | null, empty: boolean, show: ShowText): string {
  if (empty) return "empty";
  if (!value) return "unidentified spool";
  const left = value.remainingPercent === null ? null : `${value.remainingPercent}% left`;
  const color = value.color && `#${show(value.color.slice(1))}`;
  const name = value.name ?? value.type;
  return [
    name === null ? "unknown filament" : show(name),
    color === "#00000000" ? `${color} (transparent)` : color,
    left,
  ]
    .filter(Boolean)
    .join(", ");
}

/** What to say when there is no error to show, which only means "none" if everything was read. */
function noErrorsShown(listReported: boolean, truncated: boolean): string {
  if (truncated) return "unknown (the error list couldn't be read completely)";
  return listReported ? "none" : "unknown (the printer hasn't sent its error list yet)";
}

/**
 * The short text `npm run check-printer` prints. With `share`, it leaves out the
 * job name, and every text that comes from the printer goes through `share`.
 */
export function summarize({ print, info, missing }: PrinterSnapshot, share?: ShowText): string {
  const show: ShowText = share ?? ((text) => text);
  const about = parseInfo(print, info);
  const status = parseStatus(print);
  const ams = parseAms(print);
  const { faults, notShown, listReported, truncated } = readErrors(print);
  const developerMode = about.developerMode === null ? UNKNOWN : about.developerMode ? "on" : "off";

  // Words of our own aren't checked: they are the same for every printer.
  const model = about.model && (about.model === H2D ? H2D : show(about.model));
  const isKnownState = status.state !== null && Object.values(STATES).includes(status.state);
  const state = status.state && (isKnownState ? status.state : show(status.state));
  // What is between the brackets is the printer's.
  const toolHead = status.toolHead?.replace(/\((.*)\)$/, (_, type) => `(${show(type)})`);

  const lines = [
    `Model:          ${model ?? UNKNOWN}`,
    `Firmware:       ${about.firmware === null ? UNKNOWN : show(about.firmware)}`,
    `Developer Mode: ${developerMode}`,
    `State:          ${state ?? UNKNOWN}`,
    `Stage:          ${status.stage ?? UNKNOWN}`,
    ...(share ? [] : [`Job:            ${status.jobName ?? "none"}`]),
    `Progress:       ${status.progressPercent ?? "?"}%, layer ${status.layer ?? "?"} of ${status.totalLayers ?? "?"}, ${status.minutesLeft ?? "?"} min left`,
    ...status.nozzles.map(
      (nozzle) => `${`Nozzle (${nozzle.side}):`.padEnd(16)}${temperature(nozzle.temperature)}`,
    ),
    `Bed:            ${temperature(status.bed)}`,
    `Chamber:        ${temperature(status.chamber)}`,
    `Door:           ${status.door ?? UNKNOWN}`,
    `Tool head:      ${toolHead ?? UNKNOWN}`,
    ...(ams.reported ? [] : ["AMS:            not reported"]),
    ...ams.units.flatMap((unit) => [
      `${unit.name} (${unit.model}), feeds nozzle: ${unit.feedsNozzle ?? UNKNOWN}`,
      ...unit.slots.map((slot) => `  Slot ${slot.slot}: ${spool(slot.spool, slot.empty, show)}`),
    ]),
    ...ams.externalSpools.map(
      (external) =>
        `External spool (${external.feedsNozzle}): ${spool(external.spool, external.empty, show)}`,
    ),
    ...(listReported ? [] : ["Error list:     not reported yet"]),
    ...(faults.length > 0
      ? ["Errors:"]
      : [`Errors:         ${noErrorsShown(listReported, truncated)}`]),
    ...faults
      .slice(0, MAX_ERRORS)
      .map((error) => `  ${error.code} (${error.severity ?? error.kind}): ${error.link}`),
  ];
  if (faults.length > MAX_ERRORS) {
    const left = faults.length - MAX_ERRORS;
    lines.push(`  and ${truncated ? "at least " : ""}${left} more`);
  }
  if (notShown.length > 0) {
    const codes = notShown.slice(0, MAX_ERRORS).map(({ code, kind }) => `${code} (${kind})`);
    const left = notShown.length - codes.length;
    if (left > 0) codes.push(`and ${truncated ? "at least " : ""}${left} more`);
    lines.push(`Not shown on the printer: ${codes.join(", ")}`);
  }
  const sections = new Set(cutShort(print).sections);
  if (truncated) sections.add("error list");
  const cut = [...sections];
  if (cut.length > 0) {
    lines.push(`Not read completely, so there may be more: ${cut.join(", ")}.`);
  }
  if (missing.length > 0) lines.push(`Not reported by the printer yet: ${missing.join(", ")}.`);
  return lines.join("\n");
}

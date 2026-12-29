import { isListShape, isObjectShape, type Shape } from "./fields.js";
import { isObject } from "./json.js";
import { SECTION_OF } from "./sections.js";
import { idNumber } from "./trays.js";

// Remembers exactly what the size limits took from the tracked sections, as
// paths such as `device.nozzle.info[1].type`, until that same thing arrives again.
//
// Some losses have no path of their own, and are noted with what they were part of:
//   `device.*`     fields of an object that no tool reads
//   `ams.ams[?]`   entries of a list without a usable id
//   `hms[]`        anything in a list that is always sent as a whole

/** Far more than a real printer has parts. */
const MAX_PATHS = 4096;

/** Where a value belongs. A collective place stands for everything beneath it too. */
export interface Place {
  readonly path: string;
  readonly collective: boolean;
}

export function topLevel(name: string): Place {
  return { path: name, collective: false };
}

export function unreadIn(place: Place): Place {
  return place.collective ? place : { path: `${place.path}.*`, collective: true };
}

export function fieldIn(place: Place, name: string): Place {
  return place.collective ? place : { path: `${place.path}.${name}`, collective: false };
}

export function wholeListIn(place: Place): Place {
  return place.collective ? place : { path: `${place.path}[]`, collective: true };
}

export function entryIn(place: Place, entry: unknown): Place {
  if (place.collective) return place;
  const id = isObject(entry) ? idNumber(entry) : null;
  return id === null
    ? { path: `${place.path}[?]`, collective: true }
    : { path: `${place.path}[${id}]`, collective: false };
}

export class Losses {
  /** How many entries this update lost. */
  dropped = 0;
  readonly paths: Set<string>;
  /** The top-level field being worked on, unless there is nothing (more) to note about it. */
  #field: string | undefined;

  constructor(before: Iterable<string>) {
    this.paths = new Set(before);
  }

  /** Says which top-level field the next calls are about. */
  startField(field: string): void {
    this.#field = SECTION_OF.has(field) && !this.paths.has(`${field}!`) ? field : undefined;
  }

  /** Notes that whatever is at this path is not, or not completely, what the printer sent. */
  add({ path }: Place): void {
    if (this.#field === undefined || this.paths.has(path)) return;
    if (this.paths.size < MAX_PATHS) {
      this.paths.add(path);
    } else {
      // Too many to remember one by one: `!` stays until the connection is closed.
      this.paths.add(`${this.#field}!`);
      this.#field = undefined;
    }
  }

  /** One entry or field was left out. */
  drop(place: Place): void {
    this.dropped += 1;
    this.add(place);
  }

  /** Notes everything the tools read of a value that is given up. */
  addAll(value: unknown, shape: Shape | undefined, place: Place): void {
    if (this.#field === undefined) return;
    if (place.collective) {
      this.add(place);
    } else if (isObject(value) && isObjectShape(shape)) {
      for (const [name, child] of Object.entries(value)) {
        if (Object.hasOwn(shape, name)) this.addAll(child, shape[name], fieldIn(place, name));
        else this.add(unreadIn(place));
      }
    } else if (Array.isArray(value) && isListShape(shape)) {
      if (shape[1] === "by id") {
        for (const entry of value) this.addAll(entry, shape[0], entryIn(place, entry));
      } else {
        this.add(wholeListIn(place));
      }
    } else {
      this.add(place);
    }
  }

  /** A new value came for this path. What it holds is noted separately. */
  arrived({ path, collective }: Place, value: unknown): void {
    if (this.paths.size === 0 || collective) return;
    this.paths.delete(path);
    this.paths.delete(`${path}[]`);
    if (!isObject(value)) this.paths.delete(`${path}.*`);
    if (!Array.isArray(value)) this.paths.delete(`${path}[?]`);
  }

  /**
   * Forgets the parts without a path of their own if the printer sent the whole
   * object or list again: `held` and `sent` are what we have and what came, by name or path.
   */
  restated({ path }: Place, held: () => Iterable<string>, sent: () => ReadonlySet<string>): void {
    if (this.paths.size === 0 || !this.paths.has(path)) return;
    const names = sent();
    for (const name of held()) if (!names.has(name)) return;
    this.paths.delete(path);
  }
}

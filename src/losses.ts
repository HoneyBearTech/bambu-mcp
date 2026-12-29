import { idNumber, type Ids, isListShape, isObjectShape, type Shape } from "./fields.js";
import { isObject } from "./json.js";

// Remembers exactly what the size limits took from the tracked sections, as
// paths such as `device.nozzle.info[1].type`, until that same thing arrives again.
// There are only as many paths as there are fields and parts that the tools read.
//
// Some losses have no path of their own, and are noted with what they were part of:
//   `device.*`     fields of an object that no tool reads
//   `ams.ams[?]`   entries with an id that no tool shows
//   `hms[]`        anything in a list that is always sent as a whole

/** Where a value belongs. A collective place stands for everything beneath it too. */
export interface Place {
  readonly path: string;
  readonly collective: boolean;
  /** The id of the list entry it is in, if any. */
  readonly entryId: number | null;
}

export function topLevel(name: string): Place {
  return { path: name, collective: false, entryId: null };
}

export function unreadIn(place: Place): Place {
  return place.collective ? place : { ...place, path: `${place.path}.*`, collective: true };
}

export function fieldIn(place: Place, name: string): Place {
  return place.collective ? place : { ...place, path: `${place.path}.${name}` };
}

export function wholeListIn(place: Place): Place {
  return place.collective ? place : { ...place, path: `${place.path}[]`, collective: true };
}

/** The id of an entry that the tools can show, or null. */
export function shownId(entry: unknown, ids: Ids, list: Place): number | null {
  const id = isObject(entry) ? idNumber(entry) : null;
  return id !== null && ids(id, list.entryId) ? id : null;
}

export function entryIn(list: Place, id: number | null): Place {
  if (list.collective) return list;
  return id === null
    ? { ...list, path: `${list.path}[?]`, collective: true }
    : { path: `${list.path}[${id}]`, collective: false, entryId: id };
}

export class Losses {
  /** How many entries this update lost. */
  dropped = 0;
  readonly paths: Set<string>;

  constructor(before: Iterable<string>) {
    this.paths = new Set(before);
  }

  /** Notes that whatever is at this path is not, or not completely, what the printer sent. */
  add({ path }: Place): void {
    this.paths.add(path);
  }

  /** One entry or field was left out. */
  drop(place: Place): void {
    this.dropped += 1;
    this.add(place);
  }

  /** Notes everything the tools read of a value that is given up. */
  addAll(value: unknown, shape: Shape | undefined, place: Place): void {
    if (place.collective) {
      this.add(place);
    } else if (isObject(value) && isObjectShape(shape)) {
      for (const [name, child] of Object.entries(value)) {
        if (Object.hasOwn(shape, name)) this.addAll(child, shape[name], fieldIn(place, name));
        else this.add(unreadIn(place));
      }
    } else if (Array.isArray(value) && isListShape(shape)) {
      const [entryShape, ids] = shape;
      if (ids) {
        for (const entry of value) {
          this.addAll(entry, entryShape, entryIn(place, shownId(entry, ids, place)));
        }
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

// Writes src/unpublishedCodes.ts: the H2D error codes that Bambu Lab publishes
// no message for. It only reads local files, and never copies a message text.
//
//   npx tsx scripts/updateUnpublishedCodes.ts <ha-bambulab clone> <H2D catalogue> <date it was read>
//
// The catalogue is the answer of https://e.bambulab.com/query.php?lang=en&d=094,
// saved as a file. A code is listed only when both sources have it without a
// text, so when they disagree, or only one has the code, it stays visible.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";

const HA_FILE = "custom_components/bambu_lab/pybambu/hms_error_text/hms_en.json.gz";
const OUTPUT = path.join(import.meta.dirname, "..", "src", "unpublishedCodes.ts");
const MODEL = "H2D";

/** For each code, the message texts, each with the models that have it. The most common one has an empty list. */
export type HaCatalogue = Record<string, Record<string, string[]>>;
export type BambuCatalogue = { ecode: string; intro: string }[];

export interface Comparison {
  /** Without a text in both. */
  both: string[];
  /** Without a text in one source, while the other has a text or doesn't have the code. */
  onlyHa: string[];
  onlyBambu: string[];
}

const isBlank = (text: string | undefined) => text !== undefined && text.trim() === "";

/** The text for the H2D: its own if it has one, and otherwise the most common one. */
function haText(messages: Record<string, string[]>): string | undefined {
  const entries = Object.entries(messages);
  const own = entries.find(([, models]) => models.includes(MODEL));
  return (own ?? entries.find(([, models]) => models.length === 0))?.[0];
}

export function compare(ha: HaCatalogue, bambu: BambuCatalogue): Comparison {
  const inHa = new Set(Object.keys(ha).filter((code) => isBlank(haText(ha[code] ?? {}))));
  const withText = new Set(bambu.filter((e) => !isBlank(e.intro)).map((e) => e.ecode));
  const inBambu = new Set(bambu.map((e) => e.ecode).filter((code) => !withText.has(code)));
  return {
    both: [...inHa.intersection(inBambu)].sort(),
    onlyHa: [...inHa.difference(inBambu)].sort(),
    onlyBambu: [...inBambu.difference(inHa)].sort(),
  };
}

function list(name: string, about: string, codes: string[], digits: number): string {
  const wrong = codes.find((code) => !new RegExp(`^[0-9A-F]{${digits}}$`).test(code));
  if (wrong !== undefined) throw new Error(`Not a code of ${digits} digits: ${wrong}`);
  const lines = codes.map((code) => `  "${code.replace(/(.{4})(?=.)/g, "$1-")}",\n`);
  return `/** ${about} */\nexport const ${name}: ReadonlySet<string> = new Set([\n${lines.join("")}]);\n`;
}

function main([clone, catalogue, date]: string[]): void {
  if (!clone || !catalogue || !/^\d{4}-\d\d-\d\d$/.test(date ?? "")) {
    throw new Error("Usage: updateUnpublishedCodes.ts <clone> <catalogue> <YYYY-MM-DD>");
  }
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", clone, ...args], { maxBuffer: 64 * 1024 * 1024 });
  const commit = git("rev-parse", "HEAD").toString().trim();
  // From the commit, not from the folder, where the file could have been changed.
  const ha = JSON.parse(gunzipSync(git("show", `${commit}:${HA_FILE}`)).toString("utf8"));
  const { data } = JSON.parse(fs.readFileSync(catalogue, "utf8"));

  const alerts = compare(ha.device_hms, data.device_hms.en);
  const errors = compare(ha.device_error, data.device_error.en);
  fs.writeFileSync(
    OUTPUT,
    `// Written by scripts/updateUnpublishedCodes.ts: don't edit by hand.
//
// H2D codes that Bambu Lab publishes no message for. The printer is taken not to
// show them. Listed only when both of these have the code without a text:
//   - ha-bambulab (MIT, see THIRD_PARTY_NOTICES.md)
//     file:   ${HA_FILE}
//     commit: ${commit}
//   - Bambu Lab's own H2D error catalogue, read ${date}

${list("UNPUBLISHED_HEALTH_ALERTS", "Health alerts (`hms`).", alerts.both, 16)}
${list("UNPUBLISHED_PRINT_ERRORS", "Print errors (`print_error`).", errors.both, 8)}`,
  );
  for (const [kind, { both, onlyHa, onlyBambu }] of Object.entries({ alerts, errors })) {
    console.log(
      `${kind}: ${both.length} listed; without a text only in ha-bambulab: ${onlyHa.length}, ` +
        `only in Bambu's catalogue: ${onlyBambu.length} ${onlyBambu.join(" ")}`,
    );
  }
}

if (import.meta.main) main(process.argv.slice(2));

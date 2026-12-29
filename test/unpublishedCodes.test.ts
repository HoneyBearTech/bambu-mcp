import "./setup.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { compare } from "../scripts/updateUnpublishedCodes.js";
import { mergeReport } from "../src/merge.js";
import { readErrors } from "../src/status.js";
import { UNPUBLISHED_HEALTH_ALERTS, UNPUBLISHED_PRINT_ERRORS } from "../src/unpublishedCodes.js";

describe("the list of codes without a published message", () => {
  it("has the code from the first real printer check", () => {
    assert.ok(UNPUBLISHED_HEALTH_ALERTS.has("0500-0200-0003-000A"));
  });

  it("has no code twice", () => {
    // The file itself: a Set has already dropped any repeats.
    const file = path.join(import.meta.dirname, "..", "src", "unpublishedCodes.ts");
    const codes = [...fs.readFileSync(file, "utf8").matchAll(/^ {2}"([^"]+)",$/gm)].map(
      ([, c]) => c,
    );
    assert.equal(codes.length, UNPUBLISHED_HEALTH_ALERTS.size + UNPUBLISHED_PRINT_ERRORS.size);
    assert.equal(new Set(codes).size, codes.length);
  });

  it("is recognized, every code of it, in what the printer sends", () => {
    const number = (hex: string) => Number.parseInt(hex.replace("-", ""), 16);
    const check = (print: object, code: string) => {
      const { faults, notShown, truncated } = readErrors(mergeReport({}, { hms: [], ...print }));
      const codes = notShown.map((error) => error.code);
      assert.deepEqual([faults, codes, truncated], [[], [code], false], code);
    };
    for (const code of UNPUBLISHED_HEALTH_ALERTS) {
      check({ hms: [{ attr: number(code.slice(0, 9)), code: number(code.slice(10)) }] }, code);
    }
    for (const code of UNPUBLISHED_PRINT_ERRORS) check({ print_error: number(code) }, code);
  });

  it("doesn't excuse any other half alert", () => {
    for (const alert of [
      { attr: 0x03001801, code: 0 },
      { attr: 0, code: 0x0003000a },
      { attr: 0x03001800 },
    ]) {
      const report = readErrors(mergeReport({}, { hms: [alert], print_error: 0 }));
      assert.deepEqual([report.faults, report.notShown, report.truncated], [[], [], true]);
    }
  });

  it("holds only well-formed codes, in order", () => {
    for (const [codes, form] of [
      [UNPUBLISHED_HEALTH_ALERTS, /^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/],
      [UNPUBLISHED_PRINT_ERRORS, /^[0-9A-F]{4}-[0-9A-F]{4}$/],
    ] as const) {
      assert.ok(codes.size > 0);
      for (const code of codes) assert.match(code, form);
      assert.deepEqual([...codes], [...codes].sort());
    }
  });

  it("leaves out codes that have a published message in either source", () => {
    for (const code of [
      "0300-0100-0001-0001",
      "0300-0100-0001-0002",
      "0300-0100-0001-0003",
      "07FE-5000-0002-0001",
      "07FF-5000-0002-0001",
      // Only one of the two sources has a text for this one.
      "0300-4000-0002-0002",
    ]) {
      assert.ok(!UNPUBLISHED_HEALTH_ALERTS.has(code), code);
    }
    for (const code of ["0300-4000", "0300-4001", "0300-4002", "0300-4005", "0700-8006"]) {
      assert.ok(!UNPUBLISHED_PRINT_ERRORS.has(code), code);
    }
  });
});

describe("making the list", () => {
  it("takes only codes that both sources have without a text for the H2D", () => {
    const ha = {
      A1: { "": [] },
      A2: { "": ["H2D"], "a text": [] },
      A3: { "": [], "a text": ["H2D"] },
      A4: { "": ["P1S"], "a text": [] },
      A5: { "": [] },
      A6: { "": [] },
      A7: { "a text": [] },
      A8: { "a text": ["H2D"] },
    };
    const blank = ["A1", "A2", "A3", "A4", "A7", "A8", "A9"].map((ecode) => ({ ecode, intro: "" }));
    assert.deepEqual(compare(ha, [...blank, { ecode: "A5", intro: "a text" }]), {
      both: ["A1", "A2"],
      onlyHa: ["A5", "A6"],
      onlyBambu: ["A3", "A4", "A7", "A8", "A9"],
    });
  });
});

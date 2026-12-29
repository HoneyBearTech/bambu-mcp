import "./setup.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  healthAlertUrl,
  parseAms,
  parseErrors,
  parseInfo,
  parseStatus,
  PRINT_ERROR_LIST_URL,
  readErrors,
  unpackTemperature,
} from "../src/status.js";
import { mergeReport } from "../src/merge.js";
import { summarize } from "../src/summary.js";
import { fixture } from "./support/fakePrinter.js";

const laser = () => fixture("h2d");
const spools = () => fixture("h2d-external-spool");

describe("packed temperatures", () => {
  it("splits the low 16 bits (current) from the high 16 bits (target)", () => {
    assert.deepEqual(unpackTemperature(4587590), { currentC: 70, targetC: 70 });
    assert.deepEqual(unpackTemperature(16056565), { currentC: 245, targetC: 245 });
    assert.deepEqual(unpackTemperature((220 << 16) | 25), { currentC: 25, targetC: 220 });
    assert.deepEqual(unpackTemperature(47), { currentC: 47, targetC: 0 });
    assert.deepEqual(unpackTemperature(0), { currentC: 0, targetC: 0 });
    assert.deepEqual(unpackTemperature(0xffffffff), { currentC: 0xffff, targetC: 0xffff });
  });

  it("gives null for anything that isn't one", () => {
    for (const odd of [undefined, null, "", "hot", -1, 1.5, Number.NaN, 2 ** 32, {}, [], true]) {
      assert.equal(unpackTemperature(odd), null, `accepted ${JSON.stringify(odd)}`);
    }
  });
});

describe("printer status", () => {
  it("reads a full H2D report", () => {
    assert.deepEqual(parseStatus(laser().pushall.print), {
      state: "printing",
      stage: "printing",
      jobName: "Sample print",
      progressPercent: 6,
      layer: 1,
      totalLayers: 200,
      minutesLeft: 549,
      speed: "standard",
      nozzles: [
        {
          side: "right",
          temperature: { currentC: 245, targetC: 245 },
          diameterMm: 0.4,
          type: "HS01",
          active: true,
          filamentFrom: { unitId: 1, slot: 4, name: "AMS 2, slot 4" },
        },
        {
          side: "left",
          temperature: { currentC: 47, targetC: 0 },
          diameterMm: 0.4,
          type: "HS01",
          active: false,
          filamentFrom: null,
        },
      ],
      bed: { currentC: 70, targetC: 70 },
      chamber: { currentC: 35, targetC: 0 },
      door: "closed",
      toolHead: "laser (LB00)",
    });
  });

  it("recognises the mounted tool head", () => {
    const head = (ext_tool: unknown) => parseStatus({ device: { ext_tool } }).toolHead;
    assert.equal(parseStatus(spools().pushall.print).toolHead, "standard print head");
    assert.equal(head({ mount: 0, type: "" }), "standard print head");
    assert.equal(head({ mount: 1, type: "LB00" }), "laser (LB00)");
    assert.equal(head({ mount: 1, type: "CP00" }), "cutter (CP00)");
    assert.equal(head({ mount: 1, type: "XX99" }), "unknown tool (XX99)");
    assert.equal(head({ mount: 1 }), null);
    assert.equal(head("odd"), null);
  });

  it("reads the door, also from flags longer than 32 bits", () => {
    const door = (stat: unknown) => parseStatus({ stat }).door;
    assert.equal(door("46258008"), "closed");
    assert.equal(door("46A58008"), "open");
    assert.equal(door("1638A181F0"), "open");
    assert.equal(door("zz"), null);
    assert.equal(door(5), null);
  });

  it("shows the nozzle in use as unknown while it is switching", () => {
    const active = (state: number) =>
      parseStatus({
        device: { extruder: { state, info: [{ id: 0 }, { id: 1 }] } },
      }).nozzles.map((nozzle) => nozzle.active);
    assert.deepEqual(active(0x02), [true, false]);
    assert.deepEqual(active(0x12), [false, true]);
    assert.deepEqual(active(0xf2), [null, null]);
  });

  it("falls back to the older separate fields", () => {
    const status = parseStatus({
      nozzle_temper: 210.5,
      nozzle_target_temper: 220,
      bed_temper: 55,
      bed_target_temper: 60,
      chamber_temper: 30,
      gcode_file: "/data/plate.gcode",
    });
    assert.deepEqual(status.nozzles[0]!.temperature, { currentC: 210.5, targetC: 220 });
    assert.deepEqual(status.bed, { currentC: 55, targetC: 60 });
    assert.deepEqual(status.chamber, { currentC: 30, targetC: null });
    assert.equal(status.jobName, "/data/plate.gcode");
  });

  it("names speeds and states, and passes on ones it doesn't know", () => {
    const speeds = [1, 2, 3, 4, 9].map((spd_lvl) => parseStatus({ spd_lvl }).speed);
    assert.deepEqual(speeds, ["silent", "standard", "sport", "ludicrous", "unknown (9)"]);
    assert.equal(parseStatus({ gcode_state: "PAUSE" }).state, "paused");
    assert.equal(parseStatus({ gcode_state: "NEW_STATE" }).state, "new_state");
  });

  it("puts the stage in plain words, or gives the number", () => {
    const stage = (stg_cur: unknown, more = {}) =>
      parseStatus({ gcode_state: "RUNNING", stg_cur, ...more }).stage;
    assert.equal(stage(1), "auto bed leveling");
    assert.equal(stage(2), "preheating the bed");
    assert.equal(stage(4), "changing filament");
    assert.equal(stage("39"), "calibrating the nozzle offset");
    assert.equal(stage(-1), "idle");
    assert.equal(stage(255), "idle");
    assert.equal(stage(999), "unknown (stage 999)");
    assert.equal(stage(0, { stage: { _id: 24 } }), "loading filament", "the newer field wins");
    assert.equal(stage(0, { gcode_state: "FINISH" }), "idle");
    assert.equal(stage(4, { gcode_state: "FAILED" }), "idle");
    assert.equal(stage(undefined, { mc_print_stage: "2" }), "unknown (mc_print_stage 2)");
    assert.equal(stage(undefined), null);
    assert.equal(stage({}), null);
  });

  it("cleans up text that comes from the printer", () => {
    const { jobName } = parseStatus({ subtask_name: `a\u0000\n\u001b[31mb${"x".repeat(500)}` });
    assert.match(jobName!, /^a \[31mbx+$/);
    assert.equal(jobName!.length, 200);
  });
});

describe("filament status", () => {
  it("reads AMS 2 Pro units, their slots and the nozzle they feed", () => {
    const { units, externalSpools, nozzles } = parseAms(laser().pushall.print);
    assert.deepEqual(
      units.map(({ slots, ...unit }) => ({ ...unit, slots: slots.length })),
      [
        {
          id: 0,
          name: "AMS 1",
          model: "AMS 2 Pro",
          feedsNozzle: "left",
          humidityLevel: 5,
          humidityPercent: 1,
          temperatureC: 27,
          slots: 4,
        },
        {
          id: 1,
          name: "AMS 2",
          model: "AMS 2 Pro",
          feedsNozzle: "right",
          humidityLevel: 5,
          humidityPercent: 6,
          temperatureC: 29.7,
          slots: 4,
        },
      ],
    );
    assert.deepEqual(units[0]!.slots[1], {
      slot: 2,
      empty: false,
      spool: { type: "PLA", name: "PLA Basic", color: "#FFFFFFFF", remainingPercent: 31 },
    });
    assert.deepEqual(
      externalSpools.map((spool) => [spool.id, spool.feedsNozzle, spool.empty]),
      [
        [254, "left", true],
        [255, "right", true],
      ],
    );
    assert.equal(nozzles[0]!.filamentFrom!.name, "AMS 2, slot 4");
  });

  it("reads AMS HT units and external spools", () => {
    const { units, externalSpools, nozzles } = parseAms(spools().pushall.print);
    assert.deepEqual(
      units.map((unit) => [unit.id, unit.name, unit.model, unit.feedsNozzle]),
      [
        [0, "AMS 1", "AMS 2 Pro", "left"],
        [1, "AMS 2", "AMS", "left"],
        [2, "AMS 3", "AMS", "left"],
        [3, "AMS 4", "AMS 2 Pro", "left"],
        [128, "AMS HT 1", "AMS HT", "right"],
        [129, "AMS HT 2", "AMS HT", "right"],
      ],
    );
    assert.deepEqual(externalSpools, [
      {
        id: 254,
        feedsNozzle: "left",
        empty: false,
        spool: { type: "PLA", name: null, color: "#76D9F4FF", remainingPercent: null },
      },
      {
        id: 255,
        feedsNozzle: "right",
        empty: false,
        spool: { type: "TPU", name: null, color: "#9B9EA0FF", remainingPercent: null },
      },
    ]);
    assert.deepEqual(nozzles[0]!.filamentFrom, {
      unitId: 255,
      slot: null,
      name: "External spool (right)",
    });
  });

  it("shows a slot as empty when its state says so", () => {
    const { units } = parseAms(spools().pushall.print);
    assert.deepEqual(units[0]!.slots[1], { slot: 2, empty: true, spool: null });
    const filled = units.flatMap((unit) => unit.slots).filter((slot) => !slot.empty);
    assert.equal(filled.length, 14);
  });

  it("tells an empty slot from one with an unidentified spool", () => {
    const { units } = parseAms({
      ams: {
        tray_exist_bits: "1",
        ams: [
          { id: "0", info: "E01", tray: [{ id: "0" }, { id: "1", tray_type: "PLA" }, { id: "x" }] },
        ],
      },
    });
    assert.deepEqual(units[0]!.slots, [
      { slot: 1, empty: false, spool: null },
      { slot: 2, empty: true, spool: null },
    ]);
    assert.equal(units[0]!.feedsNozzle, "either");
  });

  it("shows clear filament as transparent, but not where there is no spool", () => {
    const { print } = spools().pushall;
    assert.deepEqual(parseAms(print).units[3]!.slots[0], {
      slot: 1,
      empty: false,
      spool: { type: "PETG", name: "PETG Basic", color: "#00000000", remainingPercent: 32 },
    });
    const summary = summarize({
      print,
      info: undefined,
      missing: [],
      updatedAt: new Date(),
      stale: false,
    });
    assert.match(summary, /PETG Basic, #00000000 \(transparent\), 32% left/);
    const { externalSpools } = parseAms({
      vir_slot: [
        { id: "254", tray_color: "00000000", tray_type: "", tray_sub_brands: "" },
        { id: "255", tray_color: "00000000", tray_type: "TPU" },
      ],
    });
    assert.deepEqual(
      externalSpools.map(({ empty, spool }) => [empty, spool?.color]),
      [
        [true, undefined],
        [false, "#00000000"],
      ],
    );
  });

  it("uses the single external spool of older reports", () => {
    const { externalSpools } = parseAms({ vt_tray: { id: "255", tray_type: "PETG" } });
    assert.equal(externalSpools[0]!.spool!.type, "PETG");
  });
});

describe("error codes", () => {
  it("formats a health alert and links to its page for the H2D", () => {
    const [error] = parseErrors({ hms: [{ attr: 50331904, code: 65543 }] });
    assert.deepEqual(error, {
      code: "0300-0100-0001-0007",
      kind: "health alert",
      severity: "fatal",
      link: "https://e.bambulab.com/index.php?e=0300010000010007&d=094&s=device_hms&lang=en",
    });
    assert.equal(healthAlertUrl(error!.code), error!.link);
  });

  it("formats a print error and links to Bambu's list, as these have no page of their own", () => {
    assert.deepEqual(parseErrors({ print_error: 117473286 }), [
      { code: "0700-8006", kind: "print error", severity: null, link: PRINT_ERROR_LIST_URL },
    ]);
  });

  it("reads every severity", () => {
    const severities = [1, 2, 3, 4, 7].map(
      (level) => parseErrors({ hms: [{ attr: 1, code: level * 0x10000 + 1 }] })[0]!.severity,
    );
    assert.deepEqual(severities, ["fatal", "serious", "common", "info", "unknown"]);
  });

  it("handles codes with the highest bit set, and skips odd entries", () => {
    assert.equal(
      parseErrors({ hms: [{ attr: 0xff000000, code: 1 }] })[0]!.code.slice(0, 4),
      "FF00",
    );
    const odd = [
      null,
      {},
      { attr: "<script>", code: 1 },
      { attr: -1, code: 1 },
      { attr: 0, code: 0 },
    ];
    assert.deepEqual(parseErrors({ hms: odd, print_error: 0 }), []);
    assert.deepEqual(parseErrors({ hms: "odd", print_error: "odd" }), []);
  });
});

describe("errors the printer doesn't show", () => {
  const hidden = { attr: 0x05000200, code: 0x0003000a };
  const real = { attr: 50331904, code: 65543 };
  const split = (print: object) => {
    const report = readErrors(mergeReport({}, { print_error: 0, ...print }));
    const codes = (faults: { code: string }[]) => faults.map(({ code }) => code);
    return { ...report, faults: codes(report.faults), notShown: codes(report.notShown) };
  };

  it("keeps a code without a published message apart from the active errors", () => {
    const { faults, notShown, truncated } = split({ hms: [hidden] });
    assert.deepEqual([faults, notShown, truncated], [[], ["0500-0200-0003-000A"], false]);
  });

  it("splits a mixed list, and does the same for a print error", () => {
    const mixed = split({ hms: [hidden, real], print_error: 0x05008030 });
    assert.deepEqual(mixed.faults, ["0300-0100-0001-0007"]);
    assert.deepEqual(mixed.notShown, ["0500-8030", "0500-0200-0003-000A"]);
    assert.deepEqual(split({ hms: [hidden], print_error: 117473286 }).faults, ["0700-8006"]);
  });

  it("keeps a code that differs in a single digit as an active error", () => {
    const { faults, notShown } = split({ hms: [{ ...hidden, code: 0x0002000a }] });
    assert.deepEqual([faults, notShown], [["0500-0200-0002-000A"], []]);
  });

  it("still knows that the list wasn't read completely", () => {
    for (const hms of [[hidden, {}], Array.from({ length: 300 }, () => hidden)]) {
      const { faults, notShown, truncated } = split({ hms });
      assert.deepEqual([faults, notShown.length > 0, truncated], [[], true, true]);
    }
  });
});

describe("printer information", () => {
  it("reads the model, the firmware and Developer Mode", () => {
    const { pushall, get_version } = laser();
    assert.deepEqual(parseInfo(pushall.print, get_version.info), {
      model: "Bambu Lab H2D",
      firmware: "01.01.01.00",
      developerMode: false,
    });
  });

  it("knows Developer Mode is on when commands need no signature", () => {
    const mode = (fun: unknown) => parseInfo({ fun }, undefined).developerMode;
    assert.equal(mode("20000000"), false);
    assert.equal(mode("41AFFF9CFB"), false);
    assert.equal(mode("418FFF9CFB"), true);
    assert.equal(mode("0"), true);
    assert.equal(mode(""), null);
    assert.equal(mode(undefined), null);
  });
});

describe("the printed summary", () => {
  it("never says there are no errors when part of the list was left out", () => {
    const show = (hms: object[]) =>
      summarize({
        print: mergeReport({}, { ...laser().pushall.print, hms }),
        info: undefined,
        missing: [],
        updatedAt: new Date(),
        stale: false,
      });
    const unreadable = Array.from({ length: 257 }, () => ({}));
    assert.match(show([]), /Errors: +none/);
    assert.doesNotMatch(show([]), /Not read completely/);
    assert.doesNotMatch(show(unreadable), /Errors: +none/);
    assert.match(show(unreadable), /Not read completely.*: error list\./);
  });

  it("lists the codes the printer doesn't show on a line of their own", () => {
    const show = (print: object) =>
      summarize({
        print: mergeReport({}, { ...laser().pushall.print, ...print }),
        info: undefined,
        missing: [],
        updatedAt: new Date(),
        stale: false,
      });
    const hidden = { attr: 0x05000200, code: 0x0003000a };
    const real = { attr: 50331904, code: 65543 };
    const line = "\nNot shown on the printer: 0500-0200-0003-000A (health alert)";

    assert.ok(show({ hms: [hidden] }).endsWith(`\nErrors:         none${line}`));
    assert.doesNotMatch(show({ hms: [real] }), /Not shown on the printer/);
    const mixed = show({ hms: [hidden, real], print_error: 0x05008030 });
    assert.match(
      mixed,
      /\nErrors:\n {2}0300-0100-0001-0007 \(fatal\): \S+\nNot shown on the printer: /,
    );
    assert.match(mixed, /: 0500-8030 \(print error\), 0500-0200-0003-000A \(health alert\)$/);

    const many = (length: number) => show({ hms: Array.from({ length }, () => hidden) });
    assert.match(many(25), /Errors: +none\nNot shown.*, and 5 more$/);
    for (const unsure of [show({ hms: [hidden, {}] }), many(300)]) {
      assert.match(
        unsure,
        /\nErrors: +unknown \(the error list couldn't be read completely\)\nNot shown on the printer: .*\nNot read completely.*: error list\./,
      );
    }
    assert.match(many(300), /and at least 236 more\n/);
    const halfRead = show({ hms: [hidden, { attr: "x", code: 1 }] });
    assert.match(
      halfRead,
      /\nErrors: +unknown \(.*\)\nNot shown on the printer: 0500-0200-0003-000A/,
    );
    const { hms: _, ...noList } = laser().pushall.print;
    const notSent = {
      print: noList,
      info: undefined,
      missing: [],
      updatedAt: new Date(),
      stale: false,
    };
    assert.match(
      summarize(notSent),
      /\nErrors: +unknown \(the printer hasn't sent its error list yet\)/,
    );
  });
});

describe("missing and odd values", () => {
  it("never crash, and read as unknown", () => {
    const names = Object.keys(laser().pushall.print);
    const oddities = [null, "", "odd", -1, 1e99, true, [], [null], [[]], {}, { info: "odd" }];
    for (const odd of oddities) {
      const everything = Object.fromEntries(names.map((name) => [name, odd]));
      for (const print of [
        everything,
        {
          device: Object.fromEntries(
            ["extruder", "nozzle", "bed", "ctc", "ext_tool"].map((n) => [n, odd]),
          ),
          ams: { ams: odd },
        },
      ]) {
        assert.doesNotThrow(() => {
          parseStatus(print);
          parseAms(print);
          parseErrors(print);
          parseInfo(print, print);
          summarize({
            print,
            info: undefined,
            missing: [],
            updatedAt: new Date(),
            stale: false,
          });
        }, JSON.stringify(odd));
      }
    }
    const empty = parseStatus({});
    assert.deepEqual(empty.nozzles, []);
    assert.ok(Object.entries(empty).every(([key, value]) => key === "nozzles" || value === null));
  });
});

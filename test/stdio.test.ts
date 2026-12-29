import "./setup.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { APP_VERSION } from "../src/version.js";
import { printerSettings, repo, start } from "./support/child.js";
import {
  ACCESS_CODE,
  type FakePrinter,
  fixture,
  startFakePrinter,
  until,
  UNUSED_PORT,
} from "./support/fakePrinter.js";

const TOOLS = ["get_ams_status", "get_printer_errors", "get_printer_info", "get_printer_status"];
const SERVER = "test/support/runServer.ts";

const cleanups: (() => unknown)[] = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

function startServer(script: string, settings: NodeJS.ProcessEnv = {}) {
  const server = start(script, settings);
  cleanups.push(() => server.child.kill("SIGKILL"));
  return server;
}

async function printerWith(status?: object): Promise<FakePrinter> {
  const printer = await startFakePrinter(status ? { status } : {});
  cleanups.push(() => printer.close());
  return printer;
}

const read = (result: any) => JSON.parse(result.content[0].text);

function assertCleanOutput(server: ReturnType<typeof start>, secret = ACCESS_CODE): void {
  for (const line of server.lines()) {
    assert.equal(JSON.parse(line).jsonrpc, "2.0", `not a protocol message: ${line}`);
  }
  assert.ok(!server.output.stdout.includes(secret), "the access code is on stdout");
  assert.ok(!server.output.stderr.includes(secret), "the access code is on stderr");
}

describe("the server, started as a chat app does", () => {
  it("lists exactly four read-only tools, with no settings and no printer", async () => {
    // The real entry point, not the test wrapper.
    const server = startServer("src/index.ts");
    const { serverInfo } = await server.initialize();
    assert.deepEqual(
      { name: serverInfo.name, version: serverInfo.version },
      { name: "bambu", version: APP_VERSION },
    );
    const { tools } = await server.request("tools/list");
    assert.deepEqual(tools.map((tool: any) => tool.name).sort(), TOOLS);
    for (const tool of tools) {
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.deepEqual(tool.inputSchema.properties ?? {}, {}, `${tool.name} takes no input`);
    }
    const result = await server.callTool("get_printer_status");
    assert.equal(result.isError, true);
    assert.match(read(result).error, /Missing settings: BAMBU_HOST/);
    server.child.stdin.end();
    assert.deepEqual(await server.exited, { code: 0, signal: null });
    assertCleanOutput(server);
  });

  it("answers all four tools from the printer's status", async () => {
    const status = fixture("h2d").pushall;
    status.print.hms = [{ attr: 50331904, code: 65543 }];
    status.print.print_error = 117473286;
    status.print.subtask_name = `job ${ACCESS_CODE}`;
    const printer = await printerWith(status);
    const server = startServer(SERVER, printerSettings(printer));
    await server.initialize();

    const now = read(await server.callTool("get_printer_status"));
    assert.equal(now.state, "printing");
    assert.equal(now.nozzles.length, 2);
    assert.equal(now.activeErrors, 2);
    assert.equal(now.jobName, "job [hidden]", "even a job named after the access code is safe");
    assert.equal(now.warning, undefined);
    assert.equal(now.notReportedYet, undefined);

    const ams = read(await server.callTool("get_ams_status"));
    assert.equal(ams.units.length, 2);
    assert.equal(ams.message, undefined);

    const { errors } = read(await server.callTool("get_printer_errors"));
    assert.deepEqual(
      errors.map((error: any) => [error.code, error.link]),
      [
        ["0700-8006", "https://wiki.bambulab.com/en/hms/error-code"],
        [
          "0300-0100-0001-0007",
          "https://e.bambulab.com/index.php?e=0300010000010007&d=094&s=device_hms&lang=en",
        ],
      ],
    );

    const info = read(await server.callTool("get_printer_info"));
    assert.equal(info.model, "Bambu Lab H2D");
    assert.equal(info.firmware, "01.01.01.00");
    assert.equal(info.developerMode, false);
    assert.equal(info.connection.healthy, true);
    assert.equal(info.connection.connected, true);
    assert.ok(info.connection.lastReportSecondsAgo < 30);
    assert.equal(info.connection.certificateCheck, "on");

    assert.equal(printer.connectionsSeen, 1);
    assertCleanOutput(server);
  });

  it("says the printer can't be reached when it is off", async () => {
    const server = startServer(SERVER, printerSettings({ port: UNUSED_PORT, ca: "" }));
    await server.initialize();
    for (const name of ["get_printer_status", "get_ams_status", "get_printer_errors"]) {
      const result = await server.callTool(name);
      assert.equal(result.isError, true);
      assert.match(read(result).error, /can't be reached/);
    }
    const { connection } = read(await server.callTool("get_printer_info"));
    assert.equal(connection.healthy, false);
    assert.equal(connection.connected, false);
    assert.match(connection.problem, /can't be reached/);
    assertCleanOutput(server);
  });

  it("says so in every answer when the printer stays connected but stops reporting", async () => {
    const printer = await printerWith();
    const server = startServer(
      SERVER,
      printerSettings(printer, { BAMBU_TIMEOUT_SECONDS: "1", BAMBU_TEST_FRESHNESS_MS: "1000" }),
    );
    await server.initialize();
    const fresh = read(await server.callTool("get_printer_status"));
    assert.equal(fresh.outdated, undefined);
    printer.setStatus(null);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    for (const name of ["get_printer_status", "get_ams_status", "get_printer_errors"]) {
      const answer = read(await server.callTool(name));
      assert.equal(Object.keys(answer)[0], "outdated", "the notice comes first");
      assert.match(answer.outdated, /stopped reporting.*last known values, from \d+ seconds ago/);
      assert.equal(answer.lastReport, fresh.lastReport);
      assert.ok(answer.lastReportSecondsAgo >= 2);
    }
    const { connection } = read(await server.callTool("get_printer_info"));
    assert.equal(connection.healthy, false);
    assert.equal(connection.connected, true);
    assert.match(connection.problem, /stopped reporting/);
    assert.ok(connection.lastReportSecondsAgo >= 2);
    assertCleanOutput(server);
  });

  it("answers promptly when the printer reports no AMS or device data, and says so", async () => {
    const status = fixture("h2d").pushall;
    delete status.print.ams;
    delete status.print.device;
    const server = startServer(
      SERVER,
      printerSettings(await printerWith(status), { BAMBU_TIMEOUT_SECONDS: "60" }),
    );
    await server.initialize();
    const started = Date.now();
    const ams = read(await server.callTool("get_ams_status"));
    const now = read(await server.callTool("get_printer_status"));
    assert.ok(Date.now() - started < 20_000, "it waited for data that never comes");
    assert.match(ams.message, /^The printer reported no AMS data\./);
    assert.deepEqual(ams.units, []);
    assert.deepEqual(ams.notReportedYet, ["AMS", "nozzles and tool head"]);
    assert.equal(now.state, "printing");
    assert.equal(now.nozzles[0].temperature.currentC, 245, "from the older fields");
    assert.deepEqual(now.notReportedYet, ["AMS", "nozzles and tool head"]);
  });

  it("never says there are no errors before the printer has reported its error list", async () => {
    const printer = await printerWith({ print: { gcode_state: "RUNNING", mc_percent: 6 } });
    const settings = { BAMBU_TIMEOUT_SECONDS: "2", BAMBU_TEST_REQUEST_INTERVAL_MS: "0" };
    const server = startServer(SERVER, printerSettings(printer, settings));
    await server.initialize();
    for (let call = 0; call < 2; call++) {
      const answer = read(await server.callTool("get_printer_errors"));
      assert.equal(answer.errors, null);
      assert.match(answer.message, /hasn't reported its error list yet/);
      assert.deepEqual(answer.notReportedYet, ["error list", "AMS", "nozzles and tool head"]);
    }
    const now = read(await server.callTool("get_printer_status"));
    assert.equal(now.activeErrors, null);
    assert.match(now.activeErrorsNote, /hasn't reported its error list yet/);

    const status = fixture("h2d").pushall;
    status.print.hms = [{ attr: 50331904, code: 65543 }];
    printer.setStatus(status);
    const answer = read(await server.callTool("get_printer_errors"));
    assert.equal(answer.errors.length, 1);
    assert.equal(answer.message, undefined);
    assert.equal(answer.notReportedYet, undefined);
  });

  it("lists at most 20 errors, and says how many it left out", async () => {
    const alerts = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ attr: 0x03000100, code: 0x10001 + index }));
    for (const [count, leftOut] of [
      [20, undefined],
      [25, "5 more errors are not listed here."],
      [256, "236 more errors are not listed here."],
      [5_000, "At least 236 more errors are not listed here."],
    ] as const) {
      const status = fixture("h2d").pushall;
      status.print.hms = alerts(count);
      const server = startServer(SERVER, printerSettings(await printerWith(status)));
      await server.initialize();
      const answer = read(await server.callTool("get_printer_errors"));
      assert.equal(answer.errors.length, 20);
      assert.equal(answer.leftOut, leftOut);
      const now = read(await server.callTool("get_printer_status"));
      assert.equal(now.activeErrors, count > 256 ? "at least 256" : count);
      if (count > 256)
        assert.match(now.activeErrorsNote, /too long to read completely \(5000 entries\)/);
      else assert.equal(now.activeErrorsNote, undefined);
    }
  });

  it("says so when it had to leave out part of what the printer sent", async () => {
    const status = fixture("h2d").pushall;
    const repeat = (entry: object) => Array.from({ length: 256 }, () => entry);
    status.print.hms = [{ attr: 50331904, code: 65543 }, ...repeat({ note: "SECRET" })];
    status.print.vir_slot.unshift(...repeat(status.print.vir_slot[0]));
    status.print.device.nozzle.info.push(...repeat(status.print.device.nozzle.info[0]));
    const printer = await printerWith(status);
    const server = startServer(SERVER, printerSettings(printer));
    await server.initialize();
    const now = read(await server.callTool("get_printer_status"));
    assert.equal(now.activeErrors, "at least 1");
    assert.match(now.activeErrorsNote, /there may be more errors/);
    assert.equal(now.nozzles.length, 2);
    assert.match(now.nozzlesNote, /was left out/);
    const ams = read(await server.callTool("get_ams_status"));
    assert.equal(ams.units.length, 2);
    assert.match(ams.message, /was left out/);
    const errors = read(await server.callTool("get_printer_errors"));
    assert.equal(errors.errors.length, 1);
    assert.match(errors.message, /there may be more errors/);
    assert.match(server.output.stderr, /Left \d+ entries out of an oversized report/);
    assert.ok(!server.output.stderr.includes("SECRET"), "the log doesn't show what it was");

    // Without a single readable alert, that still isn't "no errors".
    const unknown = fixture("h2d").pushall;
    unknown.print.hms = repeat({}).concat({});
    const other = startServer(SERVER, printerSettings(await printerWith(unknown)));
    await other.initialize();
    assert.equal(read(await other.callTool("get_printer_status")).activeErrors, null);
    const none = read(await other.callTool("get_printer_errors"));
    assert.equal(none.errors, null);
    assert.match(none.message, /isn't known whether there are errors/);

    // Nor is an alert with a code that can't be right.
    const wrong = fixture("h2d").pushall;
    wrong.print.hms = [{ attr: 50331904, code: "9".repeat(300) }];
    const third = startServer(SERVER, printerSettings(await printerWith(wrong)));
    await third.initialize();
    const count = read(await third.callTool("get_printer_status"));
    assert.equal(count.activeErrors, null);
    assert.match(count.activeErrorsNote, /couldn't be read, so it isn't known/);
    assert.equal(read(await third.callTool("get_printer_errors")).errors, null);
  });

  it("lists codes the printer doesn't show apart from the active errors", async () => {
    const hidden = { attr: 0x05000200, code: 0x0003000a };
    const real = { attr: 50331904, code: 65543 };
    const shown = { code: "0500-0200-0003-000A", kind: "health alert" };
    const status = (print: object) => {
      const { pushall } = fixture("h2d");
      return { print: { ...pushall.print, ...print } };
    };
    const ask = async (print: object) => {
      const server = startServer(SERVER, printerSettings(await printerWith(status(print))));
      await server.initialize();
      return {
        now: read(await server.callTool("get_printer_status")),
        list: read(await server.callTool("get_printer_errors")),
        tools: (await server.request("tools/list")).tools,
      };
    };

    const only = await ask({ hms: [hidden] });
    assert.equal(only.now.activeErrors, 0);
    assert.equal(only.now.activeErrorsNote, undefined);
    assert.equal(only.now.errorsNotShownOnPrinter, 1);
    assert.deepEqual(only.list.errors, []);
    assert.equal(only.list.message, undefined);
    assert.deepEqual(only.list.notShownOnPrinter, [shown]);
    assert.equal(
      only.list.notShownOnPrinterNote,
      "Bambu publishes no message for these codes, and the printer doesn't show them.",
    );
    assert.equal(only.list.notShownOnPrinterLeftOut, undefined);
    const about = (name: string) => only.tools.find((tool: any) => tool.name === name).description;
    assert.match(about("get_printer_status"), /`errorsNotShownOnPrinter`.*not active errors/);
    assert.match(about("get_printer_errors"), /`notShownOnPrinter`.*not active errors/);

    const mixed = await ask({ hms: [hidden, real], print_error: 0x05008030 });
    assert.equal(mixed.now.activeErrors, 1);
    assert.equal(mixed.now.errorsNotShownOnPrinter, 2);
    assert.deepEqual(
      mixed.list.errors.map((error: any) => error.code),
      ["0300-0100-0001-0007"],
    );
    assert.deepEqual(mixed.list.notShownOnPrinter, [
      { code: "0500-8030", kind: "print error" },
      shown,
    ]);

    const none = await ask({ hms: [real] });
    assert.ok(!("errorsNotShownOnPrinter" in none.now));
    assert.ok(!Object.keys(none.list).some((key) => key.startsWith("notShown")));

    const many = await ask({ hms: Array.from({ length: 25 }, () => hidden) });
    assert.equal(many.now.activeErrors, 0);
    assert.equal(many.now.errorsNotShownOnPrinter, 25);
    assert.equal(many.list.notShownOnPrinter.length, 20);
    assert.match(many.list.notShownOnPrinterLeftOut, /^5 more/);

    // An error list that wasn't read completely stays unknown.
    for (const hms of [[hidden, { attr: 1 }], Array.from({ length: 300 }, () => hidden)]) {
      const unsure = await ask({ hms });
      assert.equal(unsure.now.activeErrors, null);
      assert.match(unsure.now.activeErrorsNote, /isn't known whether there are errors/);
      const least = hms.length > 256 ? "at least 256" : "at least 1";
      assert.equal(unsure.now.errorsNotShownOnPrinter, least);
      assert.equal(unsure.list.errors, null);
      assert.match(unsure.list.message, /isn't known whether there are errors/);
      assert.deepEqual(unsure.list.notShownOnPrinter[0], shown);
      if (hms.length > 256)
        assert.match(unsure.list.notShownOnPrinterLeftOut, /^At least 236 more/);
    }
  });

  it("never takes a number it would have to round for a code, or for no error", async () => {
    const hidden = '{"attr":83886592,"code":196618}';
    const { hms: _, print_error: __, ...rest } = fixture("h2d").pushall.print;
    for (const errors of [
      '"print_error":0,"hms":[{"attr":83886592,"code":196618.00000000001}]',
      `"print_error":1e-400,"hms":[${hidden}]`,
      `"print_error":0,"hms":[${hidden},{"attr":9007199254740993,"code":1e-400}]`,
    ]) {
      const printer = await printerWith();
      printer.setStatus(null);
      const server = startServer(SERVER, printerSettings(printer));
      await server.initialize();
      const answers = server.callTool("get_printer_status");
      await until(() => printer.requests.some(({ body }) => body.pushing), "it asked");
      await printer.sendReport(`{"print":${JSON.stringify(rest).slice(0, -1)},${errors}}}`);
      const now = read(await answers);
      assert.equal(now.activeErrors, null, errors);
      assert.match(now.activeErrorsNote, /isn't known whether there are errors/);
      assert.equal(read(await server.callTool("get_printer_errors")).errors, null);
    }
  });

  it("never keeps or shows the raw error fields", async () => {
    const status = fixture("h2d").pushall;
    status.print.hms = [{ attr: 50331904, code: 65543, note: "RAWVALUE" }];
    Object.assign(status.print, { err: "RAWVALUE", err2: "RAWVALUE", fail_reason: "RAWVALUE" });
    const settings = printerSettings(await printerWith(status));
    // The test's own start script asks for them, and says on stderr if it got any.
    const raw = { ...settings, BAMBU_TEST_RAW_ERRORS: "true" };
    const server = start(SERVER, raw, ["--raw-errors"]);
    cleanups.push(() => server.child.kill("SIGKILL"));
    await server.initialize();
    for (const name of TOOLS) assert.ok(!(await server.callTool(name)).isError, name);
    assert.doesNotMatch(server.output.stdout + server.output.stderr, /RAWVALUE|fail_reason/);
    assert.match(server.output.stderr, /snapshot without raw errors/);
    assert.doesNotMatch(server.output.stderr, /snapshot with raw errors/);
  });

  it("never shows the access code when the printer refuses it", async () => {
    const printer = await printerWith();
    const wrong = "55554444";
    const server = startServer(SERVER, {
      ...printerSettings(printer, { BAMBU_ACCESS_CODE: wrong }),
      // The MQTT library's debug log shows the login message unless src/env.ts switches it off.
      DEBUG: "*",
      NODE_DEBUG: "tls,net",
    });
    await server.initialize();
    const result = await server.callTool("get_printer_status");
    assert.match(read(result).error, /refused the access code/);
    server.child.stdin.end();
    await server.exited;
    assert.equal(printer.logins[0]!.password, wrong);
    assertCleanOutput(server, wrong);
  });

  it("warns in every answer when the certificate check is switched off", async () => {
    const printer = await printerWith();
    const server = startServer(
      SERVER,
      printerSettings(printer, { BAMBU_INSECURE_SKIP_TLS_VERIFY: "true" }),
    );
    await server.initialize();
    for (const name of TOOLS) {
      assert.match(read(await server.callTool(name)).warning, /certificate check is switched off/);
    }
    const info = read(await server.callTool("get_printer_info"));
    assert.equal(info.connection.certificateCheck, "switched off");
    await printer.close();
    // The server may need a moment to notice, and answers from memory until then.
    let result = await server.callTool("get_printer_status");
    const deadline = Date.now() + 20_000;
    while (!result.isError && Date.now() < deadline) {
      assert.match(read(result).warning, /switched off/);
      await new Promise((resolve) => setTimeout(resolve, 50));
      result = await server.callTool("get_printer_status");
    }
    assert.equal(result.isError, true, "the server never noticed that the printer is gone");
    assert.match(read(result).warning, /switched off/, "failures carry the warning too");
    assertCleanOutput(server);
  });

  for (const [how, stop] of [
    ["its input ends", (child) => child.stdin.end()],
    ["it gets SIGINT", (child) => child.kill("SIGINT")],
    ["it gets SIGTERM", (child) => child.kill("SIGTERM")],
  ] as [string, (child: ReturnType<typeof start>["child"]) => void][]) {
    it(`says goodbye to the printer and exits when ${how}`, async () => {
      const printer = await printerWith();
      const server = startServer(SERVER, printerSettings(printer));
      await server.initialize();
      await server.callTool("get_printer_status");
      assert.equal(printer.clientCount(), 1);
      stop(server.child);
      assert.deepEqual(await server.exited, { code: 0, signal: null });
      await until(() => printer.clientCount() === 0, "the connection slot is free");
      assert.equal(printer.goodbyes, 1);
    });
  }
});

describe("the source code", () => {
  it("needs no development packages to run", () => {
    const { dependencies } = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
    const used = new Set(["tsx"]); // npm start and the documented setup run the sources with it
    for (const name of fs.readdirSync(path.join(repo, "src"))) {
      const source = fs.readFileSync(path.join(repo, "src", name), "utf8");
      for (const [, specifier] of source.matchAll(/from "((?:@[^/"]+\/)?[^./"][^/"]*)/g)) {
        if (!specifier!.startsWith("node:")) used.add(specifier!);
      }
    }
    assert.deepEqual(
      [...used].filter((name) => !dependencies[name]),
      [],
    );
  });

  it("never writes to stdout from the server's code", () => {
    // checkPrinter.ts is a command of its own, for a person to read.
    const files = fs
      .readdirSync(path.join(repo, "src"))
      .filter((name) => name !== "checkPrinter.ts");
    for (const name of files) {
      const source = fs.readFileSync(path.join(repo, "src", name), "utf8");
      assert.doesNotMatch(source, /console\.|stdout\.write/, name);
    }
  });
});

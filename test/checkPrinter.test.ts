import "./setup.js";
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { printerSettings, start } from "./support/child.js";
import {
  ACCESS_CODE,
  fixture,
  SERIAL,
  startFakePrinter,
  until,
  UNUSED_PORT,
} from "./support/fakePrinter.js";

const cleanups: (() => unknown)[] = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

async function run(
  settings: NodeJS.ProcessEnv,
  script = "test/support/runCheck.ts",
  args: string[] = [],
) {
  const check = start(script, settings, args);
  cleanups.push(() => check.child.kill("SIGKILL"));
  const { code } = await check.exited;
  const all = check.output.stdout + check.output.stderr;
  assert.ok(!all.includes(settings.BAMBU_ACCESS_CODE ?? ACCESS_CODE), "the access code is shown");
  return { code, ...check.output };
}

describe("npm run check-printer", () => {
  it("prints a summary, disconnects and exits with 0", async () => {
    const printer = await startFakePrinter();
    cleanups.push(() => printer.close());
    const { code, stdout } = await run(printerSettings(printer));
    assert.equal(code, 0);
    assert.match(stdout, /^Connected to the printer\./);
    assert.match(stdout, /Model: +Bambu Lab H2D/);
    assert.match(stdout, /Nozzle \(right\): 245 °C \(target 245 °C\)/);
    assert.match(stdout, /Nozzle \(left\): +47 °C \(heater off\)/);
    assert.match(stdout, /Slot 2: PLA Basic, #FFFFFFFF, 31% left/);
    assert.match(stdout, /Errors: +none/);
    assert.doesNotMatch(stdout, /WARNING/);
    assert.equal(printer.connectionsSeen, 1);
    await until(() => printer.clientCount() === 0, "it disconnected");
    assert.equal(printer.goodbyes, 1);
  });

  it("fails with a clear message when the printer is off", async () => {
    const { code, stdout, stderr } = await run(printerSettings({ port: UNUSED_PORT, ca: "" }));
    assert.equal(code, 1);
    assert.equal(stdout, "");
    assert.match(stderr, /^Check failed: The printer can't be reached/);
  });

  it("fails within the time limit when the printer sends nothing", async () => {
    // The time limit is also for connecting, which can take a while on a busy computer.
    const printer = await startFakePrinter({ status: null });
    cleanups.push(() => printer.close());
    const { code, stderr } = await run(printerSettings(printer, { BAMBU_TIMEOUT_SECONDS: "4" }));
    assert.equal(code, 1);
    assert.match(stderr, /sent no status in time/);
  });

  it("fails without showing the access code when the printer refuses it", async () => {
    const printer = await startFakePrinter();
    cleanups.push(() => printer.close());
    const { code, stderr } = await run(printerSettings(printer, { BAMBU_ACCESS_CODE: "55554444" }));
    assert.equal(code, 1);
    assert.match(stderr, /refused the access code/);
  });

  it("warns when the certificate check is switched off", async () => {
    const printer = await startFakePrinter({ commonName: "SOMETHING-ELSE" });
    cleanups.push(() => printer.close());
    const { code, stdout } = await run(
      printerSettings(printer, { BAMBU_INSECURE_SKIP_TLS_VERIFY: "true" }),
    );
    assert.equal(code, 0);
    assert.match(stdout, /^WARNING: the printer's certificate check is switched off/);
  });

  it("names the missing settings, run as the real command", async () => {
    const { code, stderr } = await run({}, "src/checkPrinter.ts");
    assert.equal(code, 1);
    assert.match(stderr, /Missing settings: BAMBU_HOST, BAMBU_SERIAL, BAMBU_ACCESS_CODE/);
  });
});

describe("npm run check-printer -- --raw-errors", () => {
  const JOB = 'Grandma\'s "secret" gift';
  const FILE = "/data/Metadata/hidden_vase.gcode.3mf";

  async function check(print: object, args = ["--raw-errors"], settings = {}) {
    const { pushall } = fixture("h2d");
    const status = { print: { ...pushall.print, subtask_name: JOB, gcode_file: FILE, ...print } };
    const printer = await startFakePrinter({ status });
    cleanups.push(() => printer.close());
    const result = await run(printerSettings(printer, settings), undefined, args);
    assert.equal(result.code, 0, result.stderr);
    return { ...result, requests: printer.requests.map(({ body }) => body) };
  }
  const rawPart = (stdout: string) => JSON.parse(/\n(\{\n.*\n\})\n/s.exec(stdout)![1]!);

  const alert = {
    attr: 0x05000200,
    code: 0x0003000a,
    timestamp: 1798000000,
    extra: { deep: ["kept", null, true] },
  };
  const raw = {
    gcode_state: "IDLE",
    print_error: 0,
    mc_print_error_code: "0",
    err: "0",
    err2: 7,
    fail_reason: "50348044",
    hms: [alert, { attr: 1 }, "odd"],
  };

  it("prints every raw field as sent, and leaves out the job name", async () => {
    const { stdout, requests } = await check(raw);
    assert.deepEqual(rawPart(stdout), raw);
    assert.doesNotMatch(stdout, /Not sent:/);
    assert.match(stdout, /^Connected to the printer\./);
    assert.match(stdout, /Not shown on the printer: 0500-0200-0003-000A/);
    assert.doesNotMatch(stdout, /^Job:/m);
    assert.doesNotMatch(stdout, /Grandma/);
    // Nothing new is sent to the printer.
    assert.deepEqual(requests.map((body) => Object.values<any>(body)[0].command).sort(), [
      "get_version",
      "pushall",
    ]);
  });

  it("prints none of it without the option", async () => {
    const { stdout } = await check(raw, []);
    assert.doesNotMatch(stdout, /Raw error|timestamp|kept|fail_reason|err2|50348044/);
    assert.match(stdout, /Job: +Grandma's "secret" gift/);
  });

  it("names the fields that the printer didn't send", async () => {
    const missing = { err: undefined, mc_print_error_code: undefined, fail_reason: undefined };
    const { stdout } = await check(missing);
    assert.match(stdout, /Not sent: mc_print_error_code, err, err2, fail_reason\./);
    assert.deepEqual(Object.keys(rawPart(stdout)), ["gcode_state", "print_error", "hms"]);
  });

  it("replaces texts with the printer's details or the names, wherever they turn up", async () => {
    const planted = [
      `code ${ACCESS_CODE}, serial ${SERIAL} or ${SERIAL.toLowerCase()}`,
      "from 127.0.0.1:8883 and LOCALHOST",
      `job ${JOB} or ${encodeURIComponent(JOB)}`,
      `file ${FILE}, hidden_vase.gcode.3mf or hidden_vase`,
    ];
    const { stdout, stderr } = await check(
      {
        hms: [{ ...alert, planted, [SERIAL]: Number(ACCESS_CODE) }],
        fail_reason: planted.join(),
        err: { [JOB]: FILE },
      },
      undefined,
      { BAMBU_HOST: "localhost" },
    );
    const [entry] = rawPart(stdout).hms;
    assert.ok(entry.planted.every((text: string) => /^\[text, \d+ characters\]$/.test(text)));
    assert.equal(entry["[text, 14 characters]"], "[number, hidden]");
    assert.match(stdout, /"timestamp": 1798000000/);
    const secrets = [ACCESS_CODE, SERIAL, "127.0.0.1", "localhost", "Grandma", "secret", "vase"];
    for (const secret of secrets) {
      const shown = (stdout + stderr).toLowerCase().includes(secret.toLowerCase());
      assert.ok(!shown, `${secret} is shown`);
    }
  });

  it("shows only numbers, and says so, when a name is too long to keep", async () => {
    const { stdout } = await check({ ...raw, subtask_name: "x".repeat(1025) });
    assert.match(stdout, /Not every job or file name could be kept.*is replaced\./);
    const { gcode_state, print_error, err } = rawPart(stdout);
    assert.deepEqual([gcode_state, print_error, err], ["[text, 4 characters]", 0, "0"]);
    assert.doesNotMatch(stdout, /kept"|xxx/);
  });

  it("never shows a private value from an error message", async () => {
    const planted = `lost ${SERIAL} at 127.0.0.1 during ${JOB}`;
    for (const kind of ["unexpected", "quoted"]) {
      const settings = printerSettings(
        { port: UNUSED_PORT, ca: "" },
        { BAMBU_TEST_FAILURE: planted, BAMBU_TEST_FAILURE_KIND: kind },
      );
      assert.ok((await run(settings)).stderr.includes(planted), "it is a real check");
      const { code, stdout, stderr } = await run(settings, undefined, ["--raw-errors"]);
      assert.equal(code, 1);
      assert.equal(stdout, "");
      assert.equal(stderr, "Check failed: something unexpected went wrong.\n");
    }
  });

  it("never quotes an unexpected error", async () => {
    const settings = printerSettings({ port: 99_999_999, ca: "" });
    const plain = await run(settings);
    assert.match(plain.stderr, /99999999/);
    const { code, stderr } = await run(settings, undefined, ["--raw-errors"]);
    assert.equal(code, 1);
    assert.equal(stderr, "Check failed: something unexpected went wrong.\n");
  });
});

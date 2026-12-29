import "./setup.js";
import assert from "node:assert/strict";
import net from "node:net";
import { X509Certificate } from "node:crypto";
import { after, describe, it } from "node:test";
import { BAMBU_CA_CERTIFICATES } from "../src/bambuCa.js";
import { checkPrinterIdentity, PrinterConnection, PrinterError } from "../src/connection.js";
import { registerSecret } from "../src/log.js";
import { parseAms, parseErrors, parseStatus, readErrors } from "../src/status.js";
import { summarize } from "../src/summary.js";
import { createAuthority } from "./support/certificates.js";
import {
  ACCESS_CODE,
  type FakePrinter,
  type FakePrinterOptions,
  fixture,
  SERIAL,
  startFakePrinter,
  testConfig,
  until,
  UNUSED_PORT,
} from "./support/fakePrinter.js";

const cleanups: (() => Promise<void>)[] = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

registerSecret(ACCESS_CODE);

async function printerWith(options: FakePrinterOptions = {}): Promise<FakePrinter> {
  const printer = await startFakePrinter(options);
  cleanups.push(() => printer.close());
  return printer;
}

function connect(printer: FakePrinter, overrides = {}, options = {}): PrinterConnection {
  const connection = new PrinterConnection(testConfig(overrides), {
    ...printer.options,
    ...options,
  });
  cleanups.push(() => connection.close());
  return connection;
}

async function failure(connection: PrinterConnection): Promise<string> {
  const error = await connection.getSnapshot().then(
    () => assert.fail("expected a refusal"),
    (reason) => reason,
  );
  assert.ok(error instanceof PrinterError, `unexpected error: ${error}`);
  assert.ok(!error.message.includes(ACCESS_CODE), "the access code is not in the message");
  assert.ok(!error.message.includes("127.0.0.1"), "the address is not in the message");
  return error.message;
}

describe("proving it is the right printer", () => {
  it("connects when the certificate is signed by a trusted authority and names the serial", async () => {
    const printer = await printerWith();
    const { print, info, missing } = await connect(printer).getSnapshot({ waitForInfo: true });
    assert.deepEqual(missing, []);
    assert.equal(print.gcode_state, "RUNNING");
    assert.ok(info);
    assert.deepEqual(printer.logins, [{ username: "bblp", password: ACCESS_CODE }]);
  });

  it("refuses a certificate from another authority, before sending the access code", async () => {
    const printer = await printerWith();
    const other = await createAuthority("Someone Else");
    const message = await failure(connect(printer, {}, { ca: [other.pem] }));
    assert.match(message, /not a valid Bambu Lab printer certificate/);
    assert.deepEqual(printer.logins, []);
  });

  it("trusts only Bambu's authorities unless told otherwise", async () => {
    const printer = await printerWith();
    const connection = new PrinterConnection(testConfig(), { port: printer.port });
    cleanups.push(() => connection.close());
    assert.match(await failure(connection), /not a valid Bambu Lab printer certificate/);
    assert.deepEqual(printer.logins, []);
  });

  it("refuses a trusted certificate for another serial, before sending the access code", async () => {
    const printer = await printerWith({ commonName: "FAKESERIAL0002" });
    assert.match(await failure(connect(printer)), /certificate for a different serial number/);
    assert.deepEqual(printer.logins, []);
  });

  it("refuses an expired certificate", async () => {
    const printer = await printerWith({ expired: true });
    assert.match(await failure(connect(printer)), /CERT_HAS_EXPIRED/);
    assert.deepEqual(printer.logins, []);
  });

  it("accepts only an exact, single name", () => {
    const check = (CN: unknown) => checkPrinterIdentity(SERIAL, { subject: { CN } as any });
    assert.equal(check(SERIAL), undefined);
    for (const name of [
      `${SERIAL}0`,
      SERIAL.toLowerCase(),
      ` ${SERIAL}`,
      "*",
      "",
      undefined,
      [SERIAL],
      [SERIAL, "other"],
    ]) {
      assert.ok(check(name) instanceof PrinterError, `accepted ${JSON.stringify(name)}`);
    }
    assert.ok(checkPrinterIdentity(SERIAL, {} as any) instanceof PrinterError);
  });

  it("connects to any certificate only when the check is switched off", async () => {
    const printer = await printerWith({ commonName: "SOMETHING-ELSE" });
    const other = await createAuthority("Someone Else");
    const connection = connect(printer, { skipTlsVerify: true }, { ca: [other.pem] });
    assert.deepEqual((await connection.getSnapshot()).missing, []);
  });

  it("ships Bambu's authorities complete and in date", () => {
    const certificates = BAMBU_CA_CERTIFICATES.map((pem) => new X509Certificate(pem));
    assert.equal(certificates.length, 9);
    const roots = certificates.filter((c) => c.subject === c.issuer && c.verify(c.publicKey));
    assert.equal(roots.length, 3);
    for (const certificate of certificates) {
      assert.equal(certificate.ca, true);
      assert.match(certificate.subject, /O=BBL Technologies Co\./);
      assert.ok(new Date(certificate.validTo) > new Date(), `${certificate.subject} has expired`);
      assert.ok(
        certificates.some((issuer) => certificate.verify(issuer.publicKey)),
        `nothing in the list signed ${certificate.subject}`,
      );
    }
  });
});

describe("when the printer doesn't answer", () => {
  it("says so when nothing listens at the address", async () => {
    const connection = new PrinterConnection(testConfig(), { port: UNUSED_PORT });
    assert.match(await failure(connection), /can't be reached.*ECONNREFUSED/);
  });

  it("gives up within the time limit when the device never replies", async () => {
    const silent = net.createServer(() => {});
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const { port } = silent.address() as net.AddressInfo;
    const started = Date.now();
    const connection = new PrinterConnection(testConfig({ timeoutMs: 1_000 }), { port });
    assert.match(await failure(connection), /can't be reached/);
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 900 && elapsed < 3_000, `took ${elapsed} ms`);
    silent.close();
  });

  it("gives up within the time limit when it connects but sends no status", async () => {
    const printer = await printerWith({ status: null });
    const started = Date.now();
    const message = await failure(connect(printer, { timeoutMs: 1_000 }));
    assert.match(message, /can't be reached: .*sent no status in time/);
    assert.ok(Date.now() - started < 3_000);
  });

  it("explains a refused access code without repeating it", async () => {
    const printer = await printerWith();
    const wrong = "55554444";
    const message = await failure(connect(printer, { accessCode: wrong }));
    assert.match(message, /refused the access code/);
    assert.ok(!message.includes(wrong));
  });

  it("connects on a later try, once the printer is back", async () => {
    const printer = await printerWith({ status: null });
    const connection = connect(printer, { timeoutMs: 700 });
    await failure(connection);
    printer.dropClients();
    await until(() => !connection.connected, "the old connection is gone");
    printer.setStatus(fixture("h2d").pushall);
    assert.deepEqual((await connection.getSnapshot()).missing, []);
  });
});

describe("keeping the status up to date", () => {
  it("merges small updates without losing other fields", async () => {
    const printer = await printerWith();
    const connection = connect(printer);
    await connection.getSnapshot();
    await printer.sendReport({
      print: {
        command: "push_status",
        mc_percent: 42,
        device: { extruder: { info: [{ id: 1, temp: (220 << 16) | 200 }] } },
      },
    });
    let snapshot = await connection.getSnapshot();
    const deadline = Date.now() + 5_000;
    while (snapshot.print.mc_percent !== 42 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      snapshot = await connection.getSnapshot();
    }
    const status = parseStatus(snapshot.print);
    assert.equal(status.progressPercent, 42);
    assert.equal(status.jobName, "Sample print");
    assert.deepEqual(
      status.nozzles.map((n) => [n.side, n.temperature]),
      [
        ["right", { currentC: 245, targetC: 245 }],
        ["left", { currentC: 200, targetC: 220 }],
      ],
    );
  });

  it("ignores broken messages and answers to other programs' commands", async () => {
    const printer = await printerWith();
    const connection = connect(printer);
    await connection.getSnapshot();
    for (const message of [
      "not json",
      "[]",
      "null",
      '"text"',
      { print: { command: "project_file", gcode_state: "FAILED" } },
      { print: "odd" },
      { info: { command: "get_version", module: "odd" } },
    ]) {
      await printer.sendReport(message);
    }
    await printer.sendReport({ print: { mc_percent: 43 } });
    const deadline = Date.now() + 5_000;
    while ((await connection.getSnapshot()).print.mc_percent !== 43) {
      assert.ok(Date.now() < deadline, "the good update never arrived");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal((await connection.getSnapshot()).print.gcode_state, "RUNNING");
  });

  it("returns what it has, marked incomplete, when only updates arrive", async () => {
    const printer = await printerWith({ status: { print: { gcode_state: "IDLE" } } });
    const snapshot = await connect(printer, { timeoutMs: 700 }).getSnapshot();
    assert.deepEqual(snapshot.missing, [
      "job status",
      "error list",
      "AMS",
      "nozzles and tool head",
    ]);
    assert.equal(snapshot.print.gcode_state, "IDLE");
  });
});

describe("when the printer goes quiet", () => {
  const quiet = { freshnessMs: 200, requestIntervalMs: 0 };
  const pushalls = (printer: FakePrinter) =>
    printer.requests.filter(({ body }) => body.pushing?.command === "pushall").length;
  const goStale = () => new Promise((resolve) => setTimeout(resolve, 300));

  it("asks again before answering, and gives the new status", async () => {
    const printer = await printerWith();
    const connection = connect(printer, {}, quiet);
    const first = await connection.getSnapshot();
    const next = fixture("h2d").pushall;
    next.print.mc_percent = 77;
    printer.setStatus(next);
    await goStale();
    const second = await connection.getSnapshot();
    assert.equal(pushalls(printer), 2);
    assert.equal(second.print.mc_percent, 77);
    assert.ok(second.updatedAt > first.updatedAt);
    assert.equal(printer.connectionsSeen, 1);
  });

  it("marks the last known status as stale when no answer comes in time", async () => {
    const printer = await printerWith();
    const connection = connect(printer, { timeoutMs: 700 }, quiet);
    const first = await connection.getSnapshot();
    printer.setStatus(null);
    await goStale();
    const started = Date.now();
    const second = await connection.getSnapshot();
    assert.ok(Date.now() - started < 3_000);
    assert.equal(second.stale, true);
    assert.deepEqual(second.updatedAt, first.updatedAt);
    assert.equal(second.print.gcode_state, "RUNNING");
  });

  it("loses nothing when only a small update answers", async () => {
    const status = fixture("h2d").pushall;
    status.print.hms = [{ attr: 0x03000100, code: 0x00010007 }];
    const printer = await printerWith({ status });
    const connection = connect(printer, {}, quiet);
    await connection.getSnapshot();
    printer.setStatus({
      print: {
        gcode_state: "PAUSE",
        mc_percent: 50,
        ams: { ams: [{ id: "0", humidity: "3" }] },
        device: { extruder: { info: [{ id: 1, temp: 50 }] } },
      },
    });
    await goStale();
    const { print, missing, stale } = await connection.getSnapshot();
    assert.deepEqual([missing, stale], [[], false]);
    const now = parseStatus(print);
    const { units } = parseAms(print);
    assert.deepEqual([now.state, now.progressPercent, now.jobName], ["paused", 50, "Sample print"]);
    assert.deepEqual(
      now.nozzles.map((nozzle) => nozzle.temperature!.currentC),
      [245, 50],
    );
    assert.deepEqual(
      units.map((unit) => [unit.humidityLevel, unit.slots.length]),
      [
        [3, 4],
        [5, 4],
      ],
    );
    assert.equal(parseErrors(print).length, 1);
  });

  it("isn't reassured by messages that say nothing about the status", async () => {
    const printer = await printerWith();
    const connection = connect(printer, { timeoutMs: 700 }, quiet);
    const first = await connection.getSnapshot();
    for (const print of [
      { command: "push_status", sequence_id: "7", msg: 1, ams: {}, unheard_of: 1 },
      { device: { extruder: {} } },
    ]) {
      printer.setStatus({ print });
      await goStale();
      const second = await connection.getSnapshot();
      assert.equal(second.stale, true);
      assert.deepEqual(second.updatedAt, first.updatedAt);
    }
  });

  it("keeps asking until the essential parts have come, but not too often", async () => {
    const core = { print: { gcode_state: "RUNNING", mc_percent: 6 } };
    const printer = await printerWith({ status: core });
    const connection = connect(printer, { timeoutMs: 2_000 }, { requestIntervalMs: 2_100 });
    const first = await connection.getSnapshot();
    assert.deepEqual(first.missing, ["error list", "AMS", "nozzles and tool head"]);
    assert.equal(pushalls(printer), 1);
    printer.setStatus(fixture("h2d").pushall);
    const second = await connection.getSnapshot();
    assert.deepEqual(second.missing, []);
    assert.equal(pushalls(printer), 2);
  });

  it("waits for a progress that can be read, and doesn't answer without the errors", async () => {
    const full = fixture("h2d").pushall;
    full.print.mc_percent = 42;
    full.print.hms = [{ attr: 0x03000100, code: 0x00010007 }];
    for (const mc_percent of [null, "", "odd", -1, 1.5, "1e-400", {}]) {
      const early = { print: { gcode_state: "RUNNING", mc_percent, hms: [] } };
      const printer = await printerWith({ status: early });
      const connection = connect(printer);
      const pending = connection.getSnapshot();
      await until(() => pushalls(printer) === 1, "the status was asked for");
      await new Promise((resolve) => setTimeout(resolve, 200));
      await printer.sendReport(full);
      const { print, missing } = await pending;
      assert.deepEqual(missing, [], `progress ${mc_percent}`);
      assert.equal(parseStatus(print).progressPercent, 42);
      assert.deepEqual(
        parseErrors(print).map((error) => error.code),
        ["0300-0100-0001-0007"],
      );
    }
    const never = { print: { gcode_state: "RUNNING", mc_percent: null, hms: [] } };
    const printer = await printerWith({ status: never });
    const { missing } = await connect(printer, { timeoutMs: 700 }).getSnapshot();
    assert.ok(missing.includes("job status"));
  });

  it("doesn't repeat a request within the interval", async () => {
    const printer = await printerWith({ status: null });
    const connection = connect(printer, { timeoutMs: 400 });
    await failure(connection);
    await failure(connection);
    assert.equal(pushalls(printer), 1);
  });

  it("doesn't repeat a request early when a timer fires early", async (t) => {
    const printer = await printerWith({ status: null });
    const connection = connect(printer, { timeoutMs: 400 });
    await failure(connection);
    // Timers may fire about a millisecond early. Make sure of it.
    const realSetTimeout = globalThis.setTimeout;
    t.mock.method(globalThis, "setTimeout", ((run: () => void, ms = 0) =>
      realSetTimeout(run, Math.max(0, ms - 50))) as any);
    await failure(connection);
    t.mock.restoreAll();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(pushalls(printer), 1);
  });

  it("soon asks again when only some of the AMS slots were reported", async () => {
    const status = fixture("h2d").pushall;
    status.print.ams.ams[0].tray.length = 1;
    const printer = await printerWith({ status });
    const connection = connect(printer, {}, { requestIntervalMs: 0 });
    assert.deepEqual((await connection.getSnapshot()).missing, ["AMS"]);
    printer.setStatus(fixture("h2d").pushall);
    const deadline = Date.now() + 10_000;
    while ((await connection.getSnapshot()).missing.length > 0) {
      assert.ok(Date.now() < deadline, "the printer was never asked again");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(pushalls(printer) >= 2);
  });

  it("doesn't ask again while reports are fresh", async () => {
    const printer = await printerWith();
    const connection = connect(printer);
    assert.equal((await connection.getSnapshot()).stale, false);
    assert.equal((await connection.getSnapshot()).stale, false);
    assert.equal(pushalls(printer), 1);
  });

  it("asks again on the next call when the first request went unanswered", async () => {
    const printer = await printerWith({ ignoreRequests: 1 });
    const connection = connect(printer, { timeoutMs: 1_500 }, { requestIntervalMs: 0 });
    assert.match(await failure(connection), /sent no status in time/);
    assert.equal(connection.connected, true);
    assert.deepEqual((await connection.getSnapshot()).missing, []);
    assert.equal(pushalls(printer), 2);
    assert.equal(printer.connectionsSeen, 1, "on the same connection");
  });

  it("fails normally when the printer hangs up while the firmware version is awaited", async () => {
    const printer = await printerWith({ version: null });
    const connection = connect(printer);
    const result = connection.getSnapshot({ waitForInfo: true }).then(
      () => assert.fail("expected an error"),
      (error) => error,
    );
    // The status has arrived once a plain call answers; the first call is now waiting for the version.
    await connection.getSnapshot();
    printer.dropClients();
    const error = await result;
    assert.ok(error instanceof PrinterError, `unexpected error: ${error}`);
    assert.match(error.message, /closed the connection/);
  });
});

describe("messages that can't be real", () => {
  const stillWorks = async (printer: FakePrinter, connection: PrinterConnection) => {
    await printer.sendReport({ print: { mc_percent: 44 } });
    const deadline = Date.now() + 10_000;
    while ((await connection.getSnapshot()).print.mc_percent !== 44) {
      assert.ok(Date.now() < deadline, "the good update never arrived");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(printer.connectionsSeen, 1);
  };

  it("ignores a report nested 40,000 levels deep", async () => {
    const printer = await printerWith();
    const connection = connect(printer);
    await connection.getSnapshot();
    const levels = 40_000;
    await printer.sendReport(
      `{"print":{"mc_percent":1,"x":${"[".repeat(levels)}${"]".repeat(levels)}}}`,
    );
    await printer.sendReport(`{"print":{"x":${'{"a":'.repeat(levels)}1${"}".repeat(levels)}}}`);
    await stillWorks(printer, connection);
  });

  it("ignores a message over 256 KB", async () => {
    const printer = await printerWith();
    const connection = connect(printer);
    await connection.getSnapshot();
    await printer.sendReport({ print: { gcode_state: "FAILED", x: "x".repeat(256 * 1024) } });
    await stillWorks(printer, connection);
    assert.equal((await connection.getSnapshot()).print.gcode_state, "RUNNING");
  });

  it("hangs up on a message far over the limit, and recovers", async () => {
    const printer = await printerWith();
    const connection = connect(printer);
    await connection.getSnapshot();
    await printer.sendReport("x".repeat(8 * 1024 * 1024));
    await until(() => !connection.connected, "it hung up");
    assert.deepEqual((await connection.getSnapshot()).missing, []);
    assert.equal(printer.connectionsSeen, 2);
  });
});

describe("after a message that was refused", () => {
  const alert = '{"attr":50331904,"code":65543}';
  const nested = (levels: number, inner: string) =>
    `${"[".repeat(levels)}${inner}${"]".repeat(levels)}`;

  it("takes a number that would be rounded for a single value, not for another level", async () => {
    const printer = await printerWith();
    const connection = connect(printer);
    await connection.getSnapshot();
    await printer.sendReport(`{"print":{"hms":[${alert}],"x":${nested(31, "1e-400")}}}`);
    await printer.sendReport({ print: { layer_num: 77 } });
    await until(async () => (await connection.getSnapshot()).print.layer_num === 77, "it came");
    const { print } = await connection.getSnapshot();
    const { faults, truncated } = readErrors(print);
    assert.deepEqual([faults.length, truncated], [1, false]);
  });

  it("doesn't say there are no errors until the printer has sent them again", async () => {
    const refused = {
      deep: `{"print":{"hms":[${alert}],"x":${nested(40, "1")}}}`,
      "deep, with a number to check": `{"print":{"hms":[${alert}]},"x":${nested(100_000, "1e-400")}}`,
      large: `{"print":{"hms":[${alert}],"x":"${"x".repeat(256 * 1024)}"}}`,
      broken: `{"print":{"hms":[${alert}],"print_error":5`,
    };
    for (const [about, message] of Object.entries(refused)) {
      const printer = await printerWith();
      const connection = connect(printer, {}, { requestIntervalMs: 60_000 });
      const before = await connection.getSnapshot();
      assert.equal(readErrors(before.print).truncated, false);

      await printer.sendReport(message);
      await printer.sendReport({ print: { layer_num: 77 } });
      await until(async () => (await connection.getSnapshot()).print.layer_num === 77, "it came");
      const { print, stale } = await connection.getSnapshot();
      assert.equal(stale, false);
      assert.equal(readErrors(print).truncated, true, about);
      assert.doesNotMatch(summarize({ ...before, print }), /Errors: +none/, about);

      // Only one of the two error fields is not enough.
      await printer.sendReport({ print: { hms: [], layer_num: 78 } });
      await until(async () => (await connection.getSnapshot()).print.layer_num === 78, "it came");
      assert.equal(readErrors((await connection.getSnapshot()).print).truncated, true, about);
      await printer.sendReport({ print: { print_error: 0, layer_num: 79 } });
      await until(async () => (await connection.getSnapshot()).print.layer_num === 79, "it came");
      assert.equal(readErrors((await connection.getSnapshot()).print).truncated, false, about);
    }
  });

  it("holds from the very first message, and asks for the full status again", async () => {
    const printer = await printerWith({ status: null });
    const connection = connect(printer, {}, { requestIntervalMs: 50 });
    const first = connection.getSnapshot();
    await until(() => printer.requests.some(({ body }) => body.pushing), "it asked");
    await printer.sendReport(`{"print":{"print_error":117473286,"x":${nested(40, "1")}}}`);
    const { print_error: _, ...rest } = fixture("h2d").pushall.print;
    await printer.sendReport({ print: rest });
    assert.equal(readErrors((await first).print).truncated, true);

    const status = fixture("h2d").pushall;
    status.print.print_error = 117473286;
    printer.setStatus(status);
    const known = async () => !readErrors((await connection.getSnapshot()).print).truncated;
    await until(known, "the full status came");
    assert.equal(readErrors((await connection.getSnapshot()).print).faults.length, 1);
  });
});

describe("being a polite client", () => {
  it("shares one connection between calls", async () => {
    const printer = await printerWith();
    const connection = connect(printer);
    await Promise.all([connection.getSnapshot(), connection.getSnapshot()]);
    await connection.getSnapshot();
    assert.equal(printer.connectionsSeen, 1);
  });

  it("only ever asks for the status and the version", async () => {
    const printer = await printerWith();
    await connect(printer).getSnapshot({ waitForInfo: true });
    assert.deepEqual(printer.requests, [
      {
        topic: `device/${SERIAL}/request`,
        body: { info: { sequence_id: "0", command: "get_version" } },
      },
      {
        topic: `device/${SERIAL}/request`,
        body: { pushing: { sequence_id: "0", command: "pushall" } },
      },
    ]);
  });

  it("reconnects on the next use after the connection drops, and not before", async () => {
    const printer = await printerWith();
    const connection = connect(printer);
    await connection.getSnapshot();
    printer.dropClients();
    await until(() => !connection.connected, "the drop is noticed");
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(printer.connectionsSeen, 1, "no reconnecting in the background");
    assert.deepEqual((await connection.getSnapshot()).missing, []);
    assert.equal(printer.connectionsSeen, 2);
  });

  it("says goodbye when closed, and stays closed", async () => {
    const printer = await printerWith();
    const connection = connect(printer);
    await connection.getSnapshot();
    await connection.close();
    await until(() => printer.clientCount() === 0, "the connection slot is free");
    assert.equal(printer.goodbyes, 1);
    assert.match(await failure(connection), /closed/);
  });

  it("can be closed while it is still connecting", async () => {
    const silent = net.createServer(() => {});
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const { port } = silent.address() as net.AddressInfo;
    const connection = new PrinterConnection(testConfig(), { port });
    const result = failure(connection);
    await connection.close();
    await result;
    silent.close();
  });
});

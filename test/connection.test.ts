import "./setup.js";
import assert from "node:assert/strict";
import net from "node:net";
import { X509Certificate } from "node:crypto";
import { after, describe, it } from "node:test";
import { BAMBU_CA_CERTIFICATES } from "../src/bambuCa.js";
import { checkPrinterIdentity, PrinterConnection, PrinterError } from "../src/connection.js";
import { registerSecret } from "../src/log.js";
import { parseStatus } from "../src/status.js";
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
  unusedPort,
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
    const { print, info, complete } = await connect(printer).getSnapshot({ waitForInfo: true });
    assert.equal(complete, true);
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
    assert.equal((await connection.getSnapshot()).complete, true);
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
    const connection = new PrinterConnection(testConfig(), { port: await unusedPort() });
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
    assert.equal((await connection.getSnapshot()).complete, true);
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
    assert.equal(snapshot.complete, false);
    assert.equal(snapshot.print.gcode_state, "IDLE");
  });
});

describe("when the printer goes quiet", () => {
  const quiet = { freshnessMs: 200 };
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

  it("keeps the AMS and nozzles when a small update looks like the answer", async () => {
    const printer = await printerWith();
    const connection = connect(printer, {}, quiet);
    await connection.getSnapshot();
    printer.setStatus({ print: { gcode_state: "PAUSE", mc_percent: 50 } });
    await goStale();
    const { print } = await connection.getSnapshot();
    assert.equal(print.gcode_state, "PAUSE");
    const { ams, device } = fixture("h2d").pushall.print;
    assert.deepEqual({ ams: print.ams, device: print.device }, { ams, device });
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
    const connection = connect(printer, { timeoutMs: 1_500 });
    assert.match(await failure(connection), /sent no status in time/);
    assert.equal(connection.connected, true);
    assert.equal((await connection.getSnapshot()).complete, true);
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

  it("ignores a report nested 100,000 levels deep", async () => {
    const printer = await printerWith();
    const connection = connect(printer);
    await connection.getSnapshot();
    const levels = 100_000;
    await printer.sendReport(
      `{"print":{"mc_percent":1,"x":${"[".repeat(levels)}${"]".repeat(levels)}}}`,
    );
    await printer.sendReport(`{"print":{"x":${'{"a":'.repeat(levels)}1${"}".repeat(levels)}}}`);
    await stillWorks(printer, connection);
  });

  it("ignores a message over 1 MB", async () => {
    const printer = await printerWith();
    const connection = connect(printer);
    await connection.getSnapshot();
    await printer.sendReport({ print: { gcode_state: "FAILED", x: "x".repeat(1024 * 1024) } });
    await stillWorks(printer, connection);
    assert.equal((await connection.getSnapshot()).print.gcode_state, "RUNNING");
  });

  it("hangs up on a message far over the limit, and recovers", async () => {
    const printer = await printerWith();
    const connection = connect(printer);
    await connection.getSnapshot();
    await printer.sendReport("x".repeat(8 * 1024 * 1024));
    await until(() => !connection.connected, "it hung up");
    assert.equal((await connection.getSnapshot()).complete, true);
    assert.equal(printer.connectionsSeen, 2);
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
    assert.equal((await connection.getSnapshot()).complete, true);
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

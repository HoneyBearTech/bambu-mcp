# Plan: bambu-h2d-mcp - first version (read-only)

## What Sean asked for
"Create me an MCP that will interact with my Bambu H2D printer."

## What we found
- The H2D can be read over your home network, with nothing sent to Bambu's cloud. A program connects to the printer
  with three things you can read off the printer's screen: its network address, its serial number and an 8-digit
  "LAN access code". Status (temperatures of both nozzles, bed and chamber, print progress, filament units, errors)
  can be read this way without changing any printer settings.
- **Controlling** the printer (pause, stop, start a print, heat) from third-party software only works after you turn
  on "LAN Only Mode" and then "Developer Mode" on the printer. That switches off the Bambu Handy app and cloud
  printing. So control is left for a later job, once you decide whether that trade is worth it.
- Some open-source printer projects switch off the check that proves they are talking to the real printer. On a
  shared network, someone could then pretend to be the printer and capture your access code. We will use a standard,
  MIT-licensed messaging library for the connection, and add our own strict check of the printer's certificate on
  top, rather than use a printer library that turns the check off.
- Other projects' code is under licences (GPL, AGPL) that would force this repo to change its own licence if we
  copied from them. We copy nothing from those projects. We use only published facts about how the printer talks, and
  test data under the MIT licence, with its notice kept.

## What we'll change
This repo is empty today (just a one-line README), so this job builds the first working version.

1. **Project setup.** TypeScript project files (Node 24, the same tooling as the Plex tool: typecheck, format/lint
   checker, test runner with an 80% coverage minimum), the dependency lock file (`package-lock.json`), an MIT
   `LICENSE`, `.gitignore` (blocks `.env`, keys and local notes) and `.env.example` with placeholder values only.
   *Checked by:* `npm ci`, the typecheck, the lint check, the tests with the coverage minimum, and the dependency
   audit (`npm audit --audit-level=high`) all pass. These are the same checks the Plex tool runs on GitHub; here the
   team runs them locally (see "Out of scope").
2. **Printer connection.** A small module, built on a standard MIT-licensed MQTT library (MQTT is the messaging system
   the printer uses, on port 8883), that opens one encrypted connection to the printer.
   - **Proving it's your printer:** the connection checks the printer's certificate against Bambu's published
     certificate authority, which we include in the repo with a note of where it came from (stored so the `.gitignore`
     rule for key files doesn't hide it). Because the printer is reached by its address but its certificate names its
     serial number, we replace the usual name check with one that requires the certificate's name to equal your
     serial number. If anything doesn't match, it refuses to connect.
   - **Settings:** three required settings (address, serial, access code) plus one optional, clearly named setting to
     skip the certificate check. That one is off by default; when it is on, every tool answer and the connection
     check say so, not just a log file. Settings come from the chat app's config or a local `.env` file next to the
     project, read without printing anything (the channel to the chat app must carry only protocol messages).
   - **Behaviour:** the server starts and lists its tools even when the printer is off or unreachable. It connects
     on first use, asks for a full status, keeps the latest status in memory and merges the small updates the
     printer sends. If no status arrives within a short wait, the tool says the printer can't be reached instead of
     hanging. It closes the connection cleanly when the chat app quits, so it doesn't use up one of the printer's few
     connection slots (shared with Bambu Studio, Home Assistant and so on).
   - **The access code** never appears in any output, log or error message. Logs go only to the log channel, never
     to the chat app's protocol channel.
   *Checked by:* tests against a fake printer that runs inside the tests on this computer only: a certificate whose
   name is the serial connects, a wrong certificate or wrong serial is refused, an offline printer gives a clear
   message within the time limit, small updates merge without wiping other fields (including the per-nozzle and
   per-AMS lists), the connection closes when input ends, and the access code never appears in output or logs.
3. **Reading the status (H2D-aware).** Turns the printer's raw status into plain fields: both nozzles (right = main,
   left), bed and chamber temperatures (current and target; the H2D packs both into one number, which we unpack),
   job name, stage, progress, layer, time left, print speed, door state, which tool head is mounted (standard print
   head, laser or cutter), filament units (AMS 2 Pro / AMS HT and external spools: type, colour, amount left,
   humidity as the printer reports it, which nozzle each feeds), error codes, firmware version, and whether Developer
   Mode is on.
   *Checked by:* tests on sample H2D status data (MIT, notice kept, any real serial numbers replaced), including the
   temperature unpacking, missing fields and odd values.
4. **The MCP tools (read-only only).** A local MCP server that a desktop chat app starts on your computer. It has four
   tools:
   - `get_printer_status` - what the printer is doing right now
   - `get_ams_status` - the filament units and spools
   - `get_printer_errors` - active error codes, each with a link to look it up on Bambu's support site where one
     exists
   - `get_printer_info` - model, firmware, connection health, whether Developer Mode is on, and a warning if the
     certificate check is switched off
   There are no tools that change anything on the printer.
   *Checked by:* a test that starts the server the way a chat app does, checks the tool list is exactly these four,
   checks nothing but protocol messages goes to the app's channel, and checks the error links are built correctly.
   A test guard blocks every network connection except to this computer itself (the fake printer), and a test
   proves that guard works.
5. **A connection check you can run.** `npm run check-printer` uses the same settings as the server, connects once,
   prints a short status summary and exits. It gives up after a time limit, ends with a failure code if it can't
   connect, and never prints the access code. You run it on a computer on your home network; this machine never
   connects to your printer.
   *Checked by:* covered by the fake-printer tests; you run it once against the real printer before you approve the
   finished pull request.
6. **Docs.** README (what it does, how to find the address, serial and access code on the H2D, how to add it to a
   desktop chat app's settings, that the access code is stored in plain text in those local files so keep them
   private, and that it is never put in the repo), `SECURITY.md` (how to report a problem), `docs/security.md` (what
   is protected and what isn't), `CHANGELOG.md`, and a public `docs/roadmap.md` listing the later phases below.
   *Checked by:* review, and a security scan the team runs locally (no secrets, addresses or serials in the repo).

## Later phases (not in this job; each would be its own plan for you to approve)
- **Phase 2 - safe controls:** pause, resume, lights, print speed; then stop, which always shows a preview and needs a
  second confirming call. Off unless you turn it on in the settings. Needs Developer Mode.
- **Phase 3 - printing:** upload and start a file, with a check that you've confirmed the plate is clear and which
  filament goes to which nozzle; heating with hard temperature limits. Each turned on separately.
- **Never:** raw G-code, moving the axes, or anything while the laser or cutter is mounted.
- **Also later, though read-only:** camera snapshots and the list of files on the printer. They use separate
  connections (a video stream and file transfer), so they're kept out of this first version to keep it small.
- **Repo setup to the OpenSSF standard** (the open-source security best-practice checklist: governance and
  contribution files, security checks, badges) as the separate "bootstrap" job.

## Who's on it
Researcher (done), Engineer, QA, Security Officer, a second security reviewer (this job handles your printer's access
code and a network connection), an independent Auditor, and a final plain-English check of what you'll read.

## Risks
- **Firmware changes.** Bambu has changed what outside software may do before, and a firmware update could break
  reading too. We keep the connection code small so it's quick to fix.
- **Certificate check on your printer.** If your H2D's certificate isn't signed the way the published notes say, the
  connection check (step 5) will fail safely. Then we'd fix the check, not switch it off by default.
- **Connection slots.** The printer accepts only a few local connections at once. With Bambu Studio, Home Assistant
  and this tool all connected, one may be refused.
- **Untested against a real H2D until you run step 5.** All tests use a fake printer and sample data.
- **Privacy.** The status shows job names and filament details to the chat app you connect it to.

## Out of scope
- **Automatic checks on GitHub (CI) and the CODEOWNERS file.** This machine's rules don't allow the team to add or
  change files in `.github/workflows` or `CODEOWNERS`. Until you add them, or allow it for this repo, the pull request
  has no automatic checks: the team runs the same checks locally and reports the results. Suggested set, copied from
  the Plex tool: tests + typecheck + lint + dependency audit, CodeQL, OpenSSF Scorecard, dependency review, DCO
  sign-off check and secret scanning.
- Any printer control, cloud login, camera or file transfer (later phases above).
- Publishing to npm or a container registry.

# Decisions log

Newest first.

## 2026-12-28 - bambu-h2d-mcp (first version)

- **Read-only first.** Control (pause, stop, start, heat) needs the printer's LAN Only Mode and Developer Mode,
  which turn off the Bambu Handy app and cloud printing. That trade is the owner's call, so control is a later,
  separately approved phase. Rejected: shipping control now behind a confirm flag the calling app can set itself.
- **LAN only, no cloud login.** The cloud API is unofficial, needs account sign-in with 2FA, and Bambu says
  impersonating its clients isn't allowed. Rejected.
- **Own small client on the MIT `mqtt` package, not a printer library.** The most complete permissive TypeScript
  printer library switches off certificate checking, so anyone on the network could pose as the printer and capture
  the access code. We verify the printer against Bambu's CA and require the certificate name to equal the serial,
  before any credential is sent. A clearly named setting can skip this, off by default, and every answer warns
  when it is on. Rejected: that library (TLS off, single maintainer, young major version); vendoring a Home
  Assistant component (Python, hand-tracked upstream).
- **Licences.** Nothing copied from GPL, AGPL or GFDL projects. Bambu CA certificates, sample status data and stage
  names come from MIT projects, credited in `THIRD_PARTY_NOTICES.md` and `test/fixtures/README.md`; identifiers in
  the samples are replaced with fakes.
- **Settings loading.** `.env` is parsed directly and only `BAMBU_*` names are taken from it; the chat app's
  settings always win. The loader's own `DOTENV_*` switches could otherwise let a stale file switch off the
  certificate check or write to the protocol channel.
- **Status cache.** Every report is merged, never replaced wholesale; the error list is reported only once the
  printer has actually sent one; answers carry their age and are marked outdated after 30 seconds without a real
  report. Messages over 1 MB, nesting deeper than 32 levels, and oversized lists are ignored or cut, so a bad
  message can't stop the server.
- **No CI or CODEOWNERS yet.** The team's rules don't allow it to add `.github/workflows` or `CODEOWNERS`. The
  team ran the same checks locally. Suggested set: tests, typecheck, lint, dependency audit, CodeQL, OpenSSF
  Scorecard, dependency review, DCO and secret scanning.

### Review findings rejected or left open
- None rejected. Two fix rounds fixed every finding raised in the first two reviews.
- Left open after the last review (fixed on 2026-12-29, see below): the 512-field cap can drop fields an
  alert or the nozzle list needs; the 2 MB cap keeps unused data (such as camera settings) and can then refuse a
  useful update; an update made only of empty nested blocks still counts as fresh; an AMS unit counts as reported
  when only some of its occupied slots are; exactly 256 alerts trigger a wrong "list cut" note; and one test
  (`doesn't repeat a request within the interval`) fails about 1 run in 20 under heavy load because a timer can fire
  a millisecond early. The first three need a printer that sends malformed, oversized or odd data; the partial AMS case can happen briefly
  in normal use; the 256 case is a counting mistake. None of them can change the printer.
- Left for the real printer: the H2D's certificate chain, door and nozzle-feed bit meanings, cutter tool code,
  the Developer Mode bit on newer firmware, and the printer menu names in the README.

## 2026-12-29 - bambu-h2d-mcp: extra fix round

- **Decision:** the owner asked on the pull request for the open review items to be fixed before merging. One more
  round fixed all six, and then each re-check's new findings, until the independent review approved.
- **What changed in the design:** the server now keeps only the fields the tools read, at every level, and only
  parts an H2D can have (nozzles 0-1, AMS units 0-3 and 128-135 and their slots, external spools 254-255). Every
  list id is stored as a number. Texts are cut to 256 characters when they arrive and copied, so the cut text
  doesn't keep the long original in memory. Numbers, codes and ids are never cut: a value that can't be read
  exactly, or is out of range, becomes unknown and the answer says so. An error list with any unreadable code is
  "unknown", never "no errors". A "data was cut short" note stays until the part that was lost is sent again.
  Progress counts as reported only when it can be read.
- **Why:** each earlier size limit (512 fields per object, 2 MB of kept data) protected memory but could drop or
  hide data the tools needed. Keeping only what the tools read keeps the largest possible status under 1.5 MB,
  so those limits were removed. The limits on each incoming message (1 MB, 2 MB unfinished, nesting depth 32)
  stay.
- **Alternatives rejected:** tuning the old limits again (each tuning opened a new hole); giving read fields
  priority under the old limits (kept unused data and still needed a 2 MB eviction step).
- **Findings rejected:** none.
- **Left open:** a print error code sent as an unquoted number in an odd form (such as `1e-400`) is rounded to 0
  while the message is read and shows as "no error". Fixing it means reading the original number text while
  parsing. No real printer is known to send numbers like that. Listed in the roadmap.
- **Also changed:** a filament colour of `00000000` with a filament type is shown as transparent instead of
  blank. This is the likely meaning (a clear PETG spool in the sample data), not yet confirmed on a real printer.

## 2026-12-29 - h2d-dismissed-errors

- **Why:** on Sean's H2D (firmware 01.04.20.00) the first real run listed one active error, `0500-0200-0003-000A`,
  that the printer's screen didn't show. Bambu's H2D catalogue gives that code no message, and Bambu Studio hides
  such codes. No "dismissed" marker was found in the printer's report.
- **Decision:** bundle the H2D codes that both ha-bambulab's MIT catalogue and Bambu's own H2D catalogue (read
  2026-12-29) give no message: 99 health alerts and 9 print errors, codes only, made by
  `scripts/updateUnpublishedCodes.ts`. They are listed apart as "not shown on the printer" and not counted as active
  errors. A code missing from either source stays an active error, so being wrong means showing too much, not too
  little. Nothing is looked up online while the tool runs.
- **Raw diagnostic:** `check-printer --raw-errors` prints the error fields as received. After two review rounds it
  fails closed: numbers are shown, and only texts that are digits, short hex or a short safe word, and that share no
  4-character run with the access code, serial, address, job or file names, are shown; anything shaped like a
  network address is hidden; everything else becomes a placeholder. The server can never turn it on.
- **Also fixed along the way:** numbers from the printer are read exactly (the open `1e-400` item from the first
  job), so a malformed number can't read as "no errors"; after a refused message the errors stay unknown until the
  printer sends them again; the message limit went from 1 MB to 256 KB to bound the cost of exact reading (the
  sample reports are 11-14 KB); and the printed summary always says "Errors: unknown" when it can't tell.
- **Alternatives rejected:** a hand-kept ignore list (manual, and could hide a later real fault); hiding every
  low-level notice (would hide real messages); a scrubber that searches for private values (each review found a new
  form that slipped through, so it was replaced by the fail-closed rule).
- **Findings rejected:** none.
- **Left open:** whether a dismissed message *with* text stays in the printer's list (Sean's `--raw-errors` run
  will show); pieces of 3 characters or fewer of a private value can still appear in the raw output, as the docs
  say; the list needs refreshing as Bambu's catalogue changes.

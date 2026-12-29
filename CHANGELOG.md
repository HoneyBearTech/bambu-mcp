# Changelog

All notable changes to bambu-mcp are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- A read-only MCP server for the Bambu Lab H2D, over the local network, with four tools:
  `get_printer_status`, `get_ams_status`, `get_printer_errors` and `get_printer_info`.
- `get_printer_status` includes the stage of the job, such as bed leveling or changing filament.
- `get_ams_status` says so plainly when the printer reports no AMS data.
- Answers list which parts of the status the printer hasn't reported yet, and never say that there are no errors
  before the printer has sent its error list. The AMS counts as reported once every slot that holds a spool has
  been reported; until then the server soon asks the printer again.
- Every answer says how old the printer's last report is. After 30 seconds without a report the server asks for
  a new one, and marks its answer as outdated if none comes. Reports without any actual value don't count.
- Limits on what the printer can send: messages over 256 KB or nested too deeply are ignored, long lists and texts
  are cut, only the values the tools read are kept, and `get_printer_errors` lists at most 20 errors. When part of
  the errors, the AMS or the nozzles had to be left out, the answers say so until that same part has been
  sent again.
- A connection that proves it is talking to your printer: the certificate must be signed by Bambu Lab and name
  the configured serial number. `BAMBU_INSECURE_SKIP_TLS_VERIFY` can switch this off, with a warning in every
  answer.
- `npm run check-printer`, which connects once and prints a short summary.
- Codes that Bambu Lab publishes no message for, and that the printer doesn't show, no longer count as active
  errors. `get_printer_errors` lists them under `notShownOnPrinter`, `get_printer_status` counts them in
  `errorsNotShownOnPrinter`, and `npm run check-printer` prints them on a line of their own. The list of codes is
  bundled.
- `npm run check-printer -- --raw-errors`, which also prints the printer's raw error and print-state fields. It shows
  only numbers and short words, and replaces every other text, anything written like a network address, and any text
  that shares 4 or more characters in a row with the access code, serial number, printer address, or a job or file
  name.
- After a message from the printer that had to be ignored, the errors are unknown or "at least" a number until the
  printer has sent them again, and `npm run check-printer` says "Errors: unknown" when it couldn't read them all.
- Numbers in the printer's messages are never rounded to another: one that can't be read exactly, such as `1e-400`,
  counts as unreadable instead of as 0.

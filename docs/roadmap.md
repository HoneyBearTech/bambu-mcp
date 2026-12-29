# Roadmap

Nothing marked **Planned** exists yet, and plans can change.

| Phase | What | Status |
| --- | --- | --- |
| 1 | Read the printer: status, filament, errors and information, plus a connection check | In the first version |
| 2 | Safe controls: pause, resume, lights and print speed; then stop, which always shows a preview and needs a second, confirming call | Planned |
| 3 | Printing: upload and start a file, after confirming that the plate is clear and which filament goes to which nozzle; heating, with hard temperature limits | Planned |
| Later | Read-only extras: camera snapshots and the list of files on the printer | Planned |
| Later | Repository setup to the OpenSSF standard (open-source security best practices) | Planned |

Controls (phases 2 and 3) will be off unless you switch them on in the settings. They need the printer's
Developer Mode, which requires LAN Only Mode and so turns off the Bambu Handy app and cloud printing.

## Next up

- Read a numeric error code exactly as it was written in the message, so that a code sent as an unquoted number
  in an odd form (such as `1e-400`) can't be rounded to 0 and read as "no error" (see `docs/decisions-log.md`,
  2026-12-29).
- Confirm the first version against a real H2D with `npm run check-printer`: certificate chain, door and
  nozzle-feed bits, cutter tool code, the Developer Mode bit and the printer menu names.
- Automatic checks on GitHub (tests, typecheck, lint, dependency audit, CodeQL, OpenSSF Scorecard, dependency
  review, DCO sign-off, secret scanning) and a CODEOWNERS file.
- Repository settings: private vulnerability reporting (`SECURITY.md` points to it), secret scanning and branch
  protection on `main`.

## Never

- Raw G-code
- Moving the axes
- Controlling anything while the laser or cutter is mounted

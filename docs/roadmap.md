# Roadmap

Nothing marked **Planned** exists yet, and plans can change.

| Phase | What | Status |
| --- | --- | --- |
| 1 | Read the printer: status, filament, errors (with codes read exactly as they were written) and information, plus a connection check | In the first version |
| 2 | Safe controls: pause, resume, lights and print speed; then stop, which always shows a preview and needs a second, confirming call | Planned |
| 3 | Printing: upload and start a file, after confirming that the plate is clear and which filament goes to which nozzle; heating, with hard temperature limits | Planned |
| Later | Read-only extras: camera snapshots and the list of files on the printer | Planned |
| Later | Repository setup to the OpenSSF standard (open-source security best practices) | Planned |

Controls (phases 2 and 3) will be off unless you switch them on in the settings. They need the printer's
Developer Mode, which requires LAN Only Mode and so turns off the Bambu Handy app and cloud printing.

## Next up

- Confirm the rest of the first version against a real H2D. One run of `npm run check-printer` on an H2D with
  firmware 01.04.20.00 matched the printer for: connecting with the certificate check, the model and firmware, the
  temperatures at idle, the door when closed, the standard print head, the AMS 2 Pro and AMS HT units with spool
  type, color and amount, empty slots, and "either" for the nozzle they feed with the filament track switch.
  Still unconfirmed: the door when open, the cutter and laser tool codes, a unit that feeds only one nozzle, the
  Developer Mode signal when it is on, the printer menu names, and whether the color `00000000` means clear
  filament.
- Run `npm run check-printer -- --raw-errors` on the H2D once now, and again before and after dismissing a
  message that has text on the printer's screen, to see whether dismissed messages stay in the error list. If they
  do, decide how to treat them (see `docs/decisions-log.md`, 2026-12-29, h2d-dismissed-errors).
- Refresh the list of codes Bambu publishes no message for (`scripts/updateUnpublishedCodes.ts`) now and then, as
  Bambu's catalogue changes.
- Automatic checks on GitHub (tests, typecheck, lint, dependency audit, CodeQL, OpenSSF Scorecard, dependency
  review, DCO sign-off, secret scanning) and a CODEOWNERS file.
- Repository settings: private vulnerability reporting (`SECURITY.md` points to it), secret scanning and branch
  protection on `main`.

## Never

- Raw G-code
- Moving the axes
- Controlling anything while the laser or cutter is mounted

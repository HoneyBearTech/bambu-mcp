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

- Fix the review items left open by the first version (see `docs/decisions-log.md`, 2026-12-28): field and size
  caps that can drop needed data, empty updates counting as fresh, partial AMS slot lists, the 256-alert note, and
  one test that fails now and then under heavy load.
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

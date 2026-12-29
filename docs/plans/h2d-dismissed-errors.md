# Plan: h2d-dismissed-errors

## What Sean asked for

After the first real-printer check: "yes" to a follow-up so that errors no longer show as active when the printer
itself doesn't show them.

## What we found

- On Sean's H2D (firmware 01.04.20.00), `npm run check-printer` listed one active error, `0500-0200-0003-000A`, while
  the printer's screen showed none. Everything else it printed matched the printer, including empty AMS 2 Pro slots
  and "feeds nozzle: either" (Sean has the filament track switch installed).
- Bambu's own H2D error catalogue lists `050002000003000A` with **no message text**. About 100 H2D codes are like
  this. Bambu Studio treats a code with no published text as an internal error: it doesn't show it and doesn't
  count it. Another project's tests use this exact code as a real fault that Bambu lists with empty text, and its
  notes say printers keep some faults in their list long after they happened, without showing them. So the entry is
  most likely a background code the screen never shows, not a message Sean dismissed.
- The printer's report has no field that marks an error as dismissed or hidden in any source we found. Error
  entries carry `attr` and `code` (some models add timestamps). The tool keeps only `attr` and `code`, so it couldn't
  see such a field even if the H2D sent one.
- The only "dismiss" options are commands sent to the printer. This tool never sends commands, and that stays so.

## What we'll change

1. **A list of the codes Bambu publishes no message for, bundled in the repo.** Only the codes, no message texts,
   for both kinds of error the printer sends: health alerts (`hms`, written like `0500-0200-0003-000A`) and print
   errors (`print_error`, written like `0700-8006`). Source: the MIT-licensed ha-bambulab project's error catalogue,
   filtered to the H2D. A code goes on the list only if that catalogue **and** Bambu's current H2D catalogue both
   give it no text, so any disagreement keeps the code visible. The list file records the ha-bambulab file path and
   commit, and the date Bambu's catalogue was read; `THIRD_PARTY_NOTICES.md` gets the credit. Nothing is taken from
   Bambu Studio or other GPL/AGPL/GFDL projects, and nothing is looked up online while the tool runs.
   *Checked by:* a test that the list contains `0500-0200-0003-000A`, that every entry is well formed, and that a
   sample of codes with published text is not on it.
2. **Show those codes separately, never silently drop them.**
   - `get_printer_errors`: `errors` lists only active errors, as now. A new `notShownOnPrinter` list holds the
     hidden codes, each with its code and kind, at most 20 with a count of any left out, and a one-line note: "Bambu
     publishes no message for these codes, and the printer doesn't show them."
   - `get_printer_status`: `activeErrors` counts only active errors. A new `errorsNotShownOnPrinter` count appears
     when there are any.
   - `check-printer`: under "Errors:" it prints the active errors (or "none"), then a separate "Not shown on the
     printer" line with the hidden codes, when there are any.
   - A code not on the list stays an active error, exactly as now. The existing safety rules stay and only look at
     active errors: an unreadable or cut-short error list is still "unknown", never "none" or "at least 0", even
     when hidden codes are present.
   - The tool descriptions the chat app reads are updated to explain the new fields.
   *Checked by:* tests of the parser, the tools over the real server connection, and the printed summary, with:
   Sean's case (only `0500-0200-0003-000A`: 0 active, 1 not shown); hidden and real codes mixed; a hidden
   `print_error`; hidden codes plus an unreadable or cut-short list (still unknown); and the existing tests still
   passing.
3. **An opt-in diagnostic: `npm run check-printer -- --raw-errors`.** It prints the printer's raw error and
   print-state fields exactly as sent: every field of every `hms` entry, `print_error`, `mc_print_error_code`,
   `err`, `err2`, `fail_reason` and `gcode_state`.
   - How: only when check-printer asks for it, the connection keeps the latest raw value of just those fields
     from each incoming message (after the existing size and depth checks). The server's normal rule of keeping
     only what the tools read, and its memory limits, don't change, and the chat-app server never turns this on.
   - Privacy: with this option, the summary leaves out the job name, and the whole output is scrubbed of the access
     code, serial number, printer address, job name and file name by a scrubber used only for this output. Because a
     future firmware could put unexpected text in these fields, the README asks you to look over the output before
     posting it.
   - It sends nothing new to the printer. It stays in the tool, off unless asked for, so a later firmware can be
     checked the same way. All printing happens in the check-printer script, as now.
   *Checked by:* tests against the fake printer, with and without the option: the raw fields appear only with it,
   missing optional fields are handled, unknown extra fields inside `hms` entries are shown, and no serial, address,
   access code, job name or file name appears even when planted inside error fields. What the server sends to the
   chat app is unchanged.
4. **Docs.**
   - README: how errors are counted, the "not shown on the printer" list, the `--raw-errors` option with the
     look-it-over advice, the tools table, and the early-version note (now tried on one real H2D).
   - `docs/security.md`: what the diagnostic keeps and prints, and what it scrubs.
   - `CHANGELOG.md`.
   - Roadmap and notes: record only what Sean's real H2D run actually showed (it connected with the certificate
     check; model, firmware, temperatures at idle, door closed, the standard print head, the AMS 2 Pro and AMS HT
     units with spool type, colour and amount, empty slots, and "either" with the filament track switch). Everything
     else stays listed as unconfirmed: door open, the cutter and laser codes, the Developer Mode signal when it's on,
     the printer menu names, and whether `00000000` means clear filament.

All the usual checks: type check, lint, tests with the 80% coverage floor, dependency audit.

**After the build, Sean's check on the real printer:** run `npm run check-printer -- --raw-errors` on the job
branch, look it over, and post the output. The next time a message with text appears on the printer's screen, run it
once before dismissing and once after, and post both. That shows whether a dismissed message with text also stays in
the list. If it does, that's a separate follow-up.

## Who's on it

Researcher (done), Engineer, QA, Security Officer, independent reviewer.

## Risks

- **The list can go out of date.** A new hidden code then shows as an active error, as today. That is the safe way
  to be wrong.
- **The rule copies Bambu Studio's behaviour, not proof of the touchscreen's.** Sean's run with `--raw-errors`
  checks it on his printer.
- **A message with text that was dismissed but stays in the list** isn't covered by this job. The diagnostic will
  show whether that happens.
- **Personal details in the diagnostic's output.** It is scrubbed, but a future firmware could put something
  unexpected in an error field, so the output should be looked over before posting.

## Out of scope

- Sending any command to the printer, including clearing or dismissing errors.
- Message texts for error codes (the tool keeps linking to Bambu's site).
- A user-set ignore list (can come later if the diagnostic shows a need).
- Other printer models.

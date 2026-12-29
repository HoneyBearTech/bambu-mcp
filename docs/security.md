# What is protected, and what isn't

## Protected

- **The connection is encrypted, and only goes to your printer.** Before the access code is sent, the device
  must show a certificate that is signed by one of Bambu Lab's own printer certificate authorities (bundled
  in `src/bambuCa.ts`) and that names exactly your `BAMBU_SERIAL`. The usual check compares the
  certificate with the network address, but Bambu's certificates name the serial number instead. If anything
  doesn't match, the server refuses to connect.
- **The access code isn't shown.** It is removed from every answer, log line and error message, and the
  messaging library's debug log, which would include it, is kept switched off.
- **Read-only.** The server sends the printer exactly two requests: "send your full status" and "send your
  version". There is no tool and no code to change anything.
- **Local only.** It opens no port on your computer, and connects to nothing but the printer. The support links
  it gives are only text: it doesn't open them.
- **Your chat app's settings win.** `.env` only fills in settings the app didn't give, and only the `BAMBU_`
  ones. Nothing in the environment can turn that around, so an old `.env` can't switch the certificate check
  off when the app says it stays on.
- **Bad messages don't stop the server.** Messages over 256 KB (the sample reports are 11 to 14 KB), nested more than 32
  levels deep or not valid JSON are ignored and logged without their content. If more than 512 KB arrives without
  completing a message, the server hangs up. An ignored message may have held a new error, so until the printer has
  sent its errors again, they are "at least" a number or unknown, never "none". The server soon asks for them again
  when it is used.
- **What it keeps is limited, and it says when something is missing.** Only the values that the tools read are
  kept, at every level of a report, and only for parts an H2D can have (so not for a third nozzle, or a part with
  an unreadable number). Lists are cut at 256 entries, and names and other free texts at 256 characters. Numbers
  and codes are never cut: a longer one is kept as the number it stands for, and one that can't be right is
  unknown. A code or other whole number has to be written in plain digits, so none is ever rounded to another.
  Together, that limits the memory a broken or hostile device can fill to a few megabytes, however much it sends.
  What is left out is counted in the log. If it came from the errors, the AMS or the nozzles and tool head, the
  answers say that there may be more, until the printer has sent that same list or field in full again. Errors
  are then "at least" a number or unknown, never "none". That includes an error whose code can't be read. The one
  exception: an AMS unit, slot, external spool or nozzle whose id can't be read, or isn't one an H2D can have, is
  ignored without a note in the answers or a count in the log (unless it comes after the first 256 entries of its
  list).
- **The raw error diagnostic is off unless you ask for it.** Only `npm run check-printer -- --raw-errors` keeps
  the printer's error and print-state fields: `hms` with every field of its entries,
  `print_error`, `mc_print_error_code`, `err`, `err2`, `fail_reason` and `gcode_state`. It holds the latest value
  of each until it exits. The limits on a message's size and depth still apply; the limits on lists and texts don't
  apply to these fields. It sends the printer nothing new, and the server that the chat app starts always has it
  switched off.
- **The diagnostic shows only what passes a check.** `true`, `false`, `null` and numbers are shown, except a number
  that contains the whole access code or serial number. A number keeps its value but not always its spelling: `1.00`
  is shown as `1` and `1e3` as `1000`. Only a number that can't be read exactly is shown as it was written. A text
  from the printer is shown only if all of this is true:
  - It is at most 32 hex digits, or a word of at most 24 characters (`A-Z a-z 0-9 _ . : -`).
  - It isn't written like an IPv4, IPv6 or MAC address. A firmware version such as `01.04.20.00` is fine.
  - It doesn't share a run of 4 or more letters or digits with the access code, the serial number, the printer's
    address (as configured, and the one it stands for), or a job or file name. Separators, upper and lower case, and
    look-alike forms of the same letter make no difference. The extension of a file name doesn't count.

  Every other text is replaced by its length, such as `[text, 37 characters]`: in the raw fields, in the names of
  fields inside them (except `attr` and `code`, which every error has), and in the summary, which leaves out the job
  name. The tool's own words and the model name "Bambu Lab H2D" aren't checked. The raw fields are always printed as
  valid JSON. An unexpected error isn't quoted.
- **The names to check against are limited too.** The diagnostic keeps at most 32 job and file names of at most 1 KB
  each. When there were more, one is longer or isn't a text or number, or a message had to be ignored, it replaces
  every text that isn't a number for the rest of the run, and says so.
- **Numbers are never rounded to another.** A number that can't be read exactly, such as `196618.00000000001` or
  `1e-400`, counts as unreadable for a code, a flag or any other whole number.
- **Empty messages don't pass for news.** A report only counts as recent when it holds at least one actual value
  about the printer's status.
- **Connection slots.** The server connects on first use, disconnects properly when the chat app closes, and
  doesn't retry in the background.

## Not protected

- **The settings files.** The access code is in plain text in `.env` or the chat app's settings file. Anyone who
  can read your files can read it.
- **What the chat app does with the answers.** Job names, filament details and printer status go to the app,
  and to whatever service it uses. The server doesn't add the serial number, network address or access code
  to its answers.
- **Text from the printer.** Job and filament names are written by whoever made the file. Control characters
  are removed and long names are cut, but the words themselves reach the chat app.
- **Short words and numbers in the raw error diagnostic.** `--raw-errors` can't tell what a short word or a number
  means, so look the output over before you post it. What can still show:
  - Numbers. Only one that contains the whole access code or serial number is replaced, not one that holds a part of
    it, or an address or a job name.
  - Pieces of 3 characters or fewer, and private values that short.
  - A job name that is translated, abbreviated or misspelled so that no 4 letters or digits in a row are the same.
  - Any other short word or up to 32 hex digits that a future firmware puts there, such as the name of a person or
    an account, or an address in an unusual form.
- **Other people on your network.** Anyone with the access code can connect to the printer without this server.
- **The printer itself**, its firmware, and Bambu's cloud.

## Switching the certificate check off

`BAMBU_INSECURE_SKIP_TLS_VERIFY=true` makes the server accept any device at the configured address. The
connection is still encrypted, but another device on your network could pretend to be the printer and capture
your access code. While it is on, every tool answer and the connection check carry a warning. Use it only to
find out what is wrong, on a network you trust, and refresh the access code afterwards.

## TLS version

The connection uses TLS 1.2. Some Bambu printer firmware is known to never answer a TLS 1.3 greeting, which
would look like a printer that is switched off.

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
- **Bad messages don't stop the server.** Messages over 1 MB, nested more than 32 levels deep or not valid JSON
  are ignored and logged without their content. If more than 2 MB arrives without completing a message, the
  server hangs up.
- **What it keeps is limited, and it says when something is missing.** Main fields that no tool reads aren't
  kept. Lists are cut at 256 entries and objects at 512 fields; the fields the tools read come first, at every
  level. At most 2 MB of status is kept. When more arrives, the server first drops details that no tool reads and
  cuts texts longer than 256 characters, then drops whole parts of the status, starting with the one that holds the
  most older data. It never drops the error list, though a list that is far too large is cut. What it leaves
  out is counted in the log. If it came from the errors, the AMS or the nozzles and tool head, the answers say
  that there may be more, until the printer has sent that same list or field in full again. If too many
  separate things were lost to remember each one, they say so until the server reconnects. Errors are then "at
  least" a number or unknown, never "none".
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

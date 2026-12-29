# bambu-mcp

[![Licence: MIT](https://img.shields.io/badge/licence-MIT-blue.svg)](LICENSE)
[![Node.js 24.2+](https://img.shields.io/badge/node-%3E%3D24.2-brightgreen.svg)](https://nodejs.org)
![Read-only](https://img.shields.io/badge/printer%20access-read--only-informational.svg)
![Local network only](https://img.shields.io/badge/cloud-not%20used-informational.svg)

An [MCP](https://modelcontextprotocol.io) server that lets a desktop chat app read what your **Bambu Lab
H2D** 3D printer is doing. It runs on your own computer and talks to the printer directly over your home
network: nothing is sent to Bambu's cloud, and no printer setting needs to change.

It is **read-only**. It can't start, stop or change anything on the printer.

> **Early version.** It has been tested against a simulated printer and sample H2D data, and tried on one real
> H2D (firmware 01.04.20.00). Run the [connection check](#3-check-the-connection) first to see that it works
> with yours.

**Contents:** [What you can ask](#what-you-can-ask) · [Setting it up](#setting-it-up) ·
[How current the answers are](#how-current-the-answers-are) · [Keep the access code private](#keep-the-access-code-private) ·
[Settings](#settings) · [If something doesn't work](#if-something-doesnt-work) · [Updating](#updating) ·
[What it doesn't do yet](#what-it-doesnt-do-yet) · [Development](#development)

## How it works

```text
chat app  ──(starts it on your computer)──▶  bambu-mcp  ──(home network, encrypted)──▶  H2D
```

The server connects to the printer's own local connection (MQTT over TLS on port 8883), using the printer's LAN
access code. Before it sends the code, it checks the printer's certificate to make sure it is talking to *your*
printer, and it refuses to connect if that check fails. It only ever asks the printer for its status and its
firmware version.

## What you can ask

The server has four tools:

| Tool | What it tells you |
| --- | --- |
| `get_printer_status` | The job, its stage (such as bed leveling), progress, layer, time left and speed; both nozzles, bed and chamber temperatures; the door; the mounted tool head (print head, laser or cutter); how many errors are active |
| `get_ams_status` | Every AMS unit and external spool: filament type, color, amount left, humidity, and which nozzle it feeds |
| `get_printer_errors` | Active error codes, each with a link to look it up on Bambu Lab's support site, and separately the codes the printer [doesn't show](#which-errors-count) |
| `get_printer_info` | Model, firmware, whether the connection works and when the printer last reported, and whether Developer Mode is on |

For example: "How long until my print is done?", "Which AMS slots are nearly empty?" or "Are there any
errors on the printer?"

Colors are given as `#RRGGBBAA`. Clear (transparent) filament shows as `#00000000`.

If the server can't read a value cleanly, it leaves it out (`null`) rather than guessing, and it never says
there are no errors unless it has actually read the printer's error list.

### Which errors count

The printer's report can hold codes that Bambu Lab publishes no message for, and that the printer doesn't show on
its screen. These don't count as active errors, but they are never silently left out:

- `get_printer_errors` lists only active errors under `errors`, and the other codes under `notShownOnPrinter`.
- `get_printer_status` counts only active errors in `activeErrors`, and the others in `errorsNotShownOnPrinter`.
  When the error list couldn't be read completely, that says "at least" a number.
- `npm run check-printer` prints them on a separate line, "Not shown on the printer". When it couldn't read the whole
  error list and has no active error to show, it says "Errors: unknown".

The [list of these codes](src/unpublishedCodes.ts) is part of this repository: nothing is looked up online. A code
that isn't on it counts as an active error, so a new one that the printer doesn't show can still turn up there.

## Setting it up

You need [Node.js](https://nodejs.org) 24.2 or newer, and a computer on the same network as the printer.

### 1. Install

```sh
git clone https://github.com/HoneyBearTech/bambu-mcp.git
cd bambu-mcp
npm ci
```

### 2. Find three things on the printer's screen

| Setting | Where to find it |
| --- | --- |
| `BAMBU_HOST`: the printer's IP address | **Settings > LAN Only** |
| `BAMBU_ACCESS_CODE`: the LAN access code | **Settings > LAN Only** |
| `BAMBU_SERIAL`: the printer's serial number (an H2D's starts with `094`) | **Settings > Device and Serial Number** |

Menu names can differ a little between firmware versions. You only need to *look* at the LAN Only page: leave
LAN Only Mode as it is. The address can change when your router restarts, so consider reserving a fixed one
for the printer in your router's settings.

### 3. Check the connection

Make a settings file from the example and open it in a text editor:

```sh
cp .env.example .env
```

Fill in the three values from step 2 (files starting with a dot are hidden in most file browsers, so open it
from the terminal or your editor), then run:

```sh
npm run check-printer
```

It connects once, prints a short summary and exits. If it can't connect, it says why and exits with a
failure code. It never prints the access code.

If the errors it lists don't match the printer's screen, this shows what the printer really sent:

```sh
npm run check-printer -- --raw-errors
```

It adds the printer's raw error and print-state fields to the summary, as JSON, and leaves out the job line.

- **Shown:** numbers, `true`, `false` and `null`, and texts that are only hex digits (at most 32) or one short word
  (at most 24 letters, digits and `_ . : -`). A number keeps its value, but not always its spelling: `1.00` is shown
  as `1` and `1e3` as `1000`. Only a number that can't be read exactly, such as `1e-400`, is shown as it was written.
- **Replaced**, for example by `[text, 37 characters]`: every other text from the printer, also in the summary (such
  as a filament name with a space in it); any text written like a network address; and any text that shares 4 or
  more letters or digits in a row with your access code, serial number, printer address, or a job or file name,
  whatever separates them. Field names follow the same rules, except `attr` and `code`, which every error has. A
  number that contains the whole access code or serial number is replaced too.
- If the tool couldn't keep or read every job and file name, every text that isn't a number is replaced, and the
  output says so.

**Look the output over before you post it anywhere.** Numbers, pieces of 3 characters or fewer, and short words that
have nothing to do with those values are shown, whatever they mean.

### 4. Add it to your chat app

Add this to your chat app's MCP server settings, with the full path to the folder from step 1:

```json
{
  "mcpServers": {
    "bambu": {
      "command": "node",
      "args": [
        "/full/path/to/bambu-mcp/node_modules/tsx/dist/cli.mjs",
        "/full/path/to/bambu-mcp/src/index.ts"
      ],
      "env": {
        "BAMBU_HOST": "printer-address-here",
        "BAMBU_SERIAL": "serial-number-here",
        "BAMBU_ACCESS_CODE": "access-code-here"
      }
    }
  }
}
```

If you filled in `.env` in step 3, you can leave out the `env` part. Values in the app's settings always win
over `.env`. If the app can't find `node`, use its full path. Restart the app afterwards.

## How current the answers are

The printer reports by itself every few seconds, and the server keeps the latest values. Every answer says how
old they are (`lastReportSecondsAgo`). When the last report is more than 30 seconds old, the server first asks
the printer for a new one. If the printer is still connected but doesn't answer in time, you get the last known
values with a notice at the top (`outdated`) that says how old they are, and `get_printer_info` shows the
connection as not healthy.

Right after connecting, the printer may not have reported everything yet. An answer then lists what is still
missing (`notReportedYet`). Until the printer has sent its error list, the tools say so instead of reporting
that there are no errors. The same goes for the rare case that the printer sends more than the server keeps, or
a value that can't be read: the answer then says that there may be more errors, filament units or nozzles than
it shows.

`get_printer_errors` lists at most 20 errors, and at most 20 codes the printer doesn't show, and says how many it
left out.

## Keep the access code private

The access code is stored **in plain text** in `.env` or in your chat app's settings file. Anyone who has it
and is on your network can read from your printer, so don't share those files, screenshots of them, or
backups of them. **Never commit it**: this repository ignores `.env`, but not other files you put it in. If it
gets out, refresh the code on the printer's LAN Only page and update your settings.

What the server shows, such as job names and filament details, goes to the chat app you connect it to. See
[docs/security.md](docs/security.md) for what is and isn't protected.

## Settings

| Setting | Required | Meaning |
| --- | --- | --- |
| `BAMBU_HOST` | Yes | The printer's address, without `http://` or a port |
| `BAMBU_SERIAL` | Yes | The printer's serial number. The printer must prove it has this one |
| `BAMBU_ACCESS_CODE` | Yes | The LAN access code |
| `BAMBU_TIMEOUT_SECONDS` | No | How long to wait for the printer, 1 to 120 seconds (default 10) |
| `BAMBU_INSECURE_SKIP_TLS_VERIFY` | No | `true` switches off the check that you're talking to your real printer. **Not recommended**: every answer then carries a warning |

## If something doesn't work

- **"The printer can't be reached"**: check that the printer is on, that this computer is on the same network,
  and that the address on the printer's screen is still the same.
- **"The printer refused the access code"**: the code changes when it is refreshed on the printer. Copy it again.
- **"The printer closed the connection"**: the printer accepts only a few connections at once, shared with
  programs such as Bambu Studio and Home Assistant. Close one and try again.
- **"Refused to connect"**: the device at that address couldn't prove it is your printer. Check the address and
  the serial number first. If both are right, please
  [open an issue](https://github.com/HoneyBearTech/bambu-mcp/issues) (without your serial or access code).

## Updating

In the folder from step 1:

```sh
git pull
npm ci
```

Then restart your chat app.

## What it doesn't do yet

- **Control the printer** (pause, resume, stop, heating, starting a print). This is planned. Controls will be
  off unless you switch them on in the settings, because they need the printer's Developer Mode, which requires
  LAN Only Mode and so turns off the Bambu Handy app and cloud printing.
- **The camera** and **the printer's file list** are planned too.
- **Other Bambu Lab printers** aren't supported: it is built and tested for the H2D only.

See the [roadmap](docs/roadmap.md) for the plan.

## Development

```sh
npm run typecheck
npm run check          # formatting and lint
npm run test:coverage  # tests, with at least 80% of lines covered
npm audit --audit-level=high
```

The tests use a simulated printer on your own computer and block every other network connection.

What's next is in the [roadmap](docs/roadmap.md), and what changed is in the [changelog](CHANGELOG.md).

## Licence

[MIT](LICENSE). Material from other projects is listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
This is an independent project, not made or endorsed by Bambu Lab.

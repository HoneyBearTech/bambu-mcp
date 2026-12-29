# bambu-mcp

An [MCP](https://modelcontextprotocol.io) server that lets a desktop chat app read what your **Bambu Lab
H2D** 3D printer is doing. It runs on your own computer and talks to the printer directly over your home
network: nothing is sent to Bambu's cloud, and no printer setting needs to change.

It is **read-only**. It can't start, stop or change anything on the printer.

> It has been tested against a simulated printer and sample H2D data. Run the
> [connection check](#3-check-the-connection) first to see that it works with yours.

## What you can ask

The server has four tools:

| Tool | What it tells you |
| --- | --- |
| `get_printer_status` | The job, its stage (such as bed leveling), progress, layer, time left and speed; both nozzles, bed and chamber temperatures; the door; the mounted tool head (print head, laser or cutter) |
| `get_ams_status` | Every AMS unit and external spool: filament type, color, amount left, humidity, and which nozzle it feeds |
| `get_printer_errors` | Active error codes, each with a link to look it up on Bambu Lab's support site |
| `get_printer_info` | Model, firmware, whether the connection works and when the printer last reported, and whether Developer Mode is on |

For example: "How long until my print is done?" or "Which AMS slots are nearly empty?"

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

Copy `.env.example` to `.env`, fill in the three values, and run:

```sh
npm run check-printer
```

It connects once, prints a short summary and exits. If it can't connect, it says why and exits with a
failure code. It never prints the access code.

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

`get_printer_errors` lists at most 20 errors and says how many it left out.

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

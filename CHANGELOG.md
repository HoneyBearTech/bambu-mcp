# Changelog

All notable changes to bambu-mcp are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- A read-only MCP server for the Bambu Lab H2D, over the local network, with four tools:
  `get_printer_status`, `get_ams_status`, `get_printer_errors` and `get_printer_info`.
- A connection that proves it is talking to your printer: the certificate must be signed by Bambu Lab and name
  the configured serial number. `BAMBU_INSECURE_SKIP_TLS_VERIFY` can switch this off, with a warning in every
  answer.
- `npm run check-printer`, which connects once and prints a short summary.

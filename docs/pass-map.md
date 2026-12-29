# Pass map

What shipped (or was found), newest first.

| Date | Job | What shipped | PR |
| --- | --- | --- | --- |
| 2026-12-29 | bambu-h2d-mcp (extra fix round) | Fixed the open review items: answers can no longer lose or hide alerts, nozzles or AMS slots because of size limits; old readings no longer look current after empty updates; unreadable error codes show as unknown, never "no errors"; memory stays small; the occasional test failure is gone. Clear filament shows as transparent. | [#1](https://github.com/HoneyBearTech/bambu-mcp/pull/1) |
| 2026-12-28 | bambu-h2d-mcp | First read-only version: a local MCP server with four tools (status, filament units, errors, printer information) over the printer's verified LAN connection, and `npm run check-printer`. No printer control. | [#1](https://github.com/HoneyBearTech/bambu-mcp/pull/1) |

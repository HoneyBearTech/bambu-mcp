# Security Policy

## Reporting a vulnerability

Please report security problems privately through
[GitHub's private vulnerability reporting](https://github.com/HoneyBearTech/bambu-mcp/security/advisories/new),
not in a public issue.

Say what you found, how to reproduce it, which version or commit you used, and what an attacker gains.
**Never include your real access code, serial number or network addresses**; replace them with made-up ones.

The target for a first response is 14 days. This is a personal project maintained by one person, so the time
a fix takes depends on the problem. Please keep the details private until a fix is published.

## Supported versions

Only the latest version on the `main` branch gets security fixes.

## Scope

In scope, for example: the access code showing up in an answer, log or error; connecting to a device that
isn't the configured printer while the certificate check is on; anything that changes the printer's state.

What the server does and doesn't protect against is described in [docs/security.md](docs/security.md).

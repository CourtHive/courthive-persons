# Security Policy

## Reporting a vulnerability

**Please do not open a public issue for a suspected vulnerability.**

Email **[charles@courthive.com](mailto:charles@courthive.com)** with:

- what the issue is and which version you found it on,
- a reproduction — the smallest request or call sequence that demonstrates it,
- what an attacker gets out of it.

You can expect an acknowledgement within a few days. If the report is confirmed, you will be told
when a fix is released, and credited in the release notes unless you would rather not be.

## Supported versions

This is a service, not a library: security fixes go into the **latest release** only. Run the
latest release.

## Scope

`courthive-persons` is the authoritative store for person records: names, dates of birth, and the
identifiers other systems know a person by. **Some of those people are minors**, so a defect that
exposes or corrupts this data has real-world consequences, and reports here are especially
welcome. Every route except `/health` requires the `X-Service-Token` shared secret, and the
service refuses to boot without one unless authentication is explicitly disabled for local
development. The realistic issues are these:

- **A route reachable without the token** — any read or write other than `/health` that answers
  without a valid `X-Service-Token`, including the event stream.
- **Personal data exposed or corrupted** — a lookup, resolve or merge that returns or changes a
  person it should not, or merges two different people.
- **Untrusted input handled unsafely** — a request body or query parameter that causes SQL
  injection, unbounded work, or a crash.
- **A supply-chain problem** — anything unexpected in this repository's dependencies or build.

Out of scope here: the services that call persons. If you are unsure where an issue belongs, send
it to the address above anyway and it will be routed.

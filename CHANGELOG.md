## 0.6.0

- Redact card numbers written with supplementary Unicode digits and preserve adjacent text across mixed digit scripts.

- Add opt-in Experience Analytics, consent controls, session recording, custom events and interaction signals. See docs/experience-analytics.md for limits.

## 0.5.0 — 2026-12-18

- Distinguish failure scenarios within a session. Check coverage before sending queued recordings. Older servers continue to receive uploads.

# 0.4.0-beta.6 — 2026-11-03

- Add Verdict v2 and positive replay evidence; deny replay network egress by default.
- Add persisted consent, local data deletion, capture expiry, and recorder memory bounds.
- Apply storage allowlists and stricter production redaction and remote configuration limits.
- Harden source-map paths and ship the standalone CLI 0.4.1-beta.11 installer.
- Include the server-side emergency-guard package.

# Changelog

## @bugcapsule/cli 0.4.1 — 2026-11-30

- Pin the standalone CLI engine to 0.4.2 (Flutter repository release v0.4.2). Other web packages stay at 0.4.0.

## 0.4.0 — 2026-11-19

- Stable release of the Web SDK based on 0.4.0-beta.6.

## Unreleased

- Add opt-in Experience Analytics entries `@bugcapsule/web/experience` and `@bugcapsule/web/experience-recording` (masked DOM recording, loaded on demand). Off unless the app calls `experience.start()`, the user grants the separate `analytics` consent purpose and the project enables it; withdrawing consent deletes queued data. The main entry is unchanged apart from internal runtime hooks and parsing the optional `experience` block of `/v1/sdk/config`. See docs/experience-analytics.md. Screen keys follow the backend's canonical rules: hash-router routes are keyed by their fragment route and sent with `routeMode`, and names keep spaces, case and decoded Unicode. Card numbers are redacted for 1-3 character separators, any digit script and up to two percent-encodings.
- Add `@bugcapsule/emergency-guard`: server-side enforcement of emergency policies for Node.js 20+. Fetches and verifies the signed policy document (ES256 against the configured trust anchor), refuses replayed or expired documents, evaluates synchronously for platform `SERVER`, and throws `EmergencyBlockedError` (RFC 9457 `503` problem) before irreversible operations. Includes per-feature failure modes, `strong` consistency checks, an optional cache file, Express-style middleware and idempotency helpers. Passes the shared `spec-fixtures/emergency-v1` vectors.

## 0.4.0-beta.4 — 2026-10-28

- Show a retry fallback when React rendering fails, including null errors; preserve custom fallbacks.

- Apply the project's `maxInteractionPayloadBytes` capture setting: WebSocket frames larger than it are recorded as `truncated`.
- Package READMEs install the `beta` dist-tag, so npm doesn't resolve an older release.

## 0.4.0-beta.3 — 2026-10-27

- Install the multi-runtime `bugcapsule` command with `npm install -g @bugcapsule/cli`; no Dart or Flutter installation is required. Native engines are downloaded with checksum verification. `bugcapsule-cli sourcemaps` remains available.
- Add opt-in inline screenshots and timeline support.

- Read capsule format v2 (interaction dependencies) as well as v1. Capsules
  are written as v2 only when they recorded an interaction dependency.
- Add opt-in WebSocket capture and offline replay: `webSocketIntegration()`,
  adapter `bugcapsule-web.websocket`, schema 1. Replay never opens a real
  socket.
- Your project's capture settings can switch off a single adapter
  (`disabledAdapters`) without affecting HTTP capture.
- `@bugcapsule/web/core` adds typed values, the interaction scheduler and
  the verdict rules, checked against the shared conformance fixtures.
- Events recorded in one task share a timestamp.

## 0.4.0-beta.2 — 2026-10-25

- Add single SDK token setup and connection status diagnostics.
- Report missing replay instrumentation and stop uploads when credentials are rejected.
- Update developer setup and integration documentation.

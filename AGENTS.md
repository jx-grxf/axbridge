# axbridge

Lets coding agents drive an iOS app in the Simulator as text. Two parts share one HTTP protocol:
the Swift package `AXBridge` (runs inside the app under test) and the npm package `axbridge-mcp`
in `mcp/` (MCP server, CLI and TUI; the installed command is `axbridge`).

## Commands

```bash
swift test                              # request parsing and auth, runs on macOS
cd mcp && npm ci && npm run build && npm test
cd mcp && npx vitest run test/ui.test.ts
xcodebuild -scheme AXBridge -destination 'generic/platform=iOS Simulator' -configuration Debug build -quiet
cd Example && xcodegen generate         # example app for end-to-end checks
```

`swift test` builds for macOS and skips everything behind `canImport(UIKit)`. After a change to
`BridgeServer`, `ScreenReader` or `TouchSynthesizer`, run the `xcodebuild` line in Debug and
Release as well, as CI does.

## Map

- `Sources/AXBridge/`: `BridgeServer` (listener, routes), `HTTP` (parsing, auth, request bodies),
  `ScreenReader` (accessibility tree to text, actions), `TouchSynthesizer` (real touches).
- `mcp/src/`: `index.ts` (all MCP tools), `bridge.ts` (HTTP client, sessions), `leases.ts` and
  `pool.ts` (which session holds which simulator), `prefs.ts` (UserDefaults), `cli.ts`, `tui.ts`,
  `ui.ts`, `analytics.ts`.
- `docs/ARCHITECTURE.md` has the protocol table, `SECURITY.md` the guarantees, `docs/RELEASING.md`
  the release steps. `docs/AGENTS.md` is a setup guide for users of axbridge, not for this repo.

## Rules

- Release builds must contain no code from the Swift package. Every source file, imports
  included, sits behind `#if DEBUG`; the server also needs UIKit and the Simulator.
- The app side listens on loopback only, checks the token on every request and refuses requests
  with an `Origin` header. Do not loosen any of these.
- Users update the Swift package and the npm package separately. A new endpoint needs a clear
  message from the MCP server when the app still has an older package.
- stdout of the MCP server carries the protocol. Never print to it outside the CLI and TUI.
- Tools that change a simulator take its lease first (`ownDevice`); reading stays allowed for other sessions.
- Several server processes share `sessions.json` and `leases.json` in `~/.cache/axbridge/`. Change them
  only under their lock with an atomic write (`filelock.ts`), and read them fresh on every call.
- Analytics never record typed text, screen contents, push payloads or deep-link queries.
- `TouchSynthesizer` uses private API. Check every selector before the touch begins: a touch that
  never ends leaves the app stuck.
- A changed endpoint, tool or limit also changes `docs/ARCHITECTURE.md`, `README.md` and
  `CHANGELOG.md`.
- Pushing a `v*` tag publishes to npm. Never tag without being asked.

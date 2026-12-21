# Sieve

A modern HTTP/HTTPS debugging proxy for macOS, built for mobile developers and QA. It does what Charles does, with fixes for the parts that slow you down:

| Charles pain point | Sieve |
| --- | --- |
| Clunky interface, weak filtering | One filter bar with a small query language (`status:4xx host:*.api.com gql:GetUser -type:image`), one-click method/status/type chips, host and GraphQL-operation sidebar, saved filters, regex anywhere |
| Can't target a URL by regex easily | Every rule matches the URL by **Contains / Wildcard / Regex / Exact**, with a live tester that shows which captured requests match as you type |
| Editing REST responses is fiddly | **Mock** (never hits the server) or **Modify** a live response: status, headers, and body by JSON merge, find & replace (regex), or full replace. "Create rule" from any request pre-fills everything |
| GraphQL calls all look like `POST /graphql` | Operation name and type are detected (JSON, batched arrays, GET, persisted queries) and shown in the list. Rules can match an operation by exact name or regex and query/mutation/subscription, and patch only that operation inside a batched response, or rewrite its variables |
| Picking a status code means typing it | Status picker on every rule: 2xx/3xx/4xx/5xx buttons with names, plus custom codes, a "keep original" option and a delay slider |
| Breakpoints are clunky | A breakpoint is just another rule (URL, regex or GraphQL operation). Paused calls open an editor for method, URL, headers and body, or status (with the picker), headers and body; then Execute, Continue unchanged or Abort. Several paused calls queue up |
| Throttling is all-or-nothing | One toolbar menu: 4G/LTE, 3G, Slow 3G, EDGE, Flaky (random drops and jitter), Offline, or custom bandwidth, latency, jitter and failure rate, optionally for specific hosts only |
| Simulator/emulator setup is manual | **Devices & Setup**: one click for a booted iOS Simulator (installs + trusts the CA, routes through the proxy) and for an Android emulator (`adb reverse`, device proxy, and the CA installed as a *system* certificate so every app trusts it) |

![Traffic](docs/screenshots/traffic.png)

Sieve follows the macOS light or dark appearance. To force one, use the toolbar button (Auto / ☀ / ☾) or View › Appearance.

![Traffic in dark mode](docs/screenshots/traffic-dark.png)

## Run it

Requires Node.js 20+ on macOS (Apple Silicon or Intel).

```bash
npm install
npm start            # builds and launches the app
npm run dist:mac     # builds release/Sieve-<version>.dmg (unsigned)
```

The app is not code-signed yet. If macOS blocks the built `.app`, run `xattr -cr /Applications/Sieve.app` once.

Sieve listens on port **9090** by default (change it in Devices & Setup). The root certificate is generated on first launch and stored in `~/Library/Application Support/Sieve/ca/`. It never leaves your machine.

## Using it

### Filter bar

Type plain text to match URL, method or GraphQL operation. Combine tokens (they are AND-ed), prefix with `-` to exclude. Several `host:` tokens (for example, picking two hosts in the sidebar) match **any** of those hosts, and the same goes for several `gql:` tokens:

| Token | Meaning |
| --- | --- |
| `/users\/\d+$/` | regex on the full URL |
| `host:*.example.com` `host:/^api/` `host:a.com,b.com` | wildcard, regex or list of hosts |
| `path:/v2/` | path contains (or `/regex/`) |
| `method:POST,PUT` | any of these methods |
| `status:4xx` `status:500-599` `status:>=400` | status class, range, comparison |
| `gql:GetUser` `gql:/^Update/` `gql:*` | GraphQL operation name; `gql:*` = any GraphQL |
| `gqltype:mutation` | GraphQL operation type |
| `type:json,image` | json html image js css xml font media graphql ws |
| `header:x-trace-id` `header:authorization=Bearer` | header present / contains |
| `body:"user_id"` `reqbody:` `resbody:` | body contains (or `/regex/`) |
| `size:>100kb` `duration:>800` | response size, time in ms |
| `is:error` `is:mocked` `is:modified` `is:pending` | state |

Keyboard: ⌘F focus filter, Esc clear, ↑/↓ move through requests, ⌘K clear session, ⌘R pause recording, ⌘N new rule, ⌘D devices.

### Rules

Select a request and choose **Create rule**. For a GraphQL request you get operation-scoped options ("Mock this operation's response", "Modify this operation's request / variables"…). Rules run top to bottom:

1. All matching **Modify request** rules (URL rewrite, headers, body, GraphQL variables)
2. The first matching **Mock** or **Block** rule answers without calling the server
3. Otherwise the request is forwarded and all matching **Modify response** rules are applied in order

Compressed responses (gzip, deflate, brotli) are decoded before editing. Rules can be exported and imported as JSON (File menu) to share with your team.

![Rule editor](docs/screenshots/rule-editor.png)

### Breakpoints

Select a request and choose **Create rule › Breakpoint**, pick **Breakpoint** in the rule editor, or type `pause /api/checkout` / `breakpoint on the response of operation GetUser` in the command box. Choose whether to pause the request (before it is sent), the response (before your app gets it), or both.

When a call pauses, an editor opens:

- **Request:** edit method, URL, headers (one `Name: value` per line) and body.
- **Response:** pick a status, edit headers and body.
- **Execute** (⌘↩) sends your edits, **Continue unchanged** sends it as is, **Abort** drops the connection.

The app waits while a call is paused. **Hide** keeps it paused and shows a "paused" counter in the toolbar. Several paused calls queue up, and **Continue all** releases them. Turning off or deleting the breakpoint rule releases its paused calls too.

![Breakpoint](docs/screenshots/breakpoint.png)

### Network conditions

Use the **Network** menu in the toolbar to simulate a network:

| Profile | Down / up | Latency | Other |
| --- | --- | --- | --- |
| 4G / LTE | 12 / 5 Mbit/s | 50 ms | ±20 ms jitter |
| 3G | 1.6 Mbit/s / 750 kbit/s | 300 ms | ±50 ms |
| Slow 3G | 400 / 400 kbit/s | 2 s | ±200 ms |
| EDGE / 2G | 240 / 200 kbit/s | 840 ms | ±150 ms |
| Flaky | 3G speeds | 300 ms | up to 1.5 s jitter, 15% of requests dropped |
| Offline | – | – | every request fails |

**Custom…** (or Devices & Setup › Network conditions) sets your own bandwidth, latency, jitter and failure percentage, and can limit throttling to specific hosts (for example `*.mycompany.com`). Throttling applies to traffic Sieve can see (HTTP and decrypted HTTPS), not to tunnelled hosts.

### Rules from plain English

The box at the top of **Rules** turns short instructions into rules. It runs entirely on your Mac with a built-in parser (no AI service, works offline). It shows what it understood and a preview before you add the rule, and **Edit before adding** opens the full editor.

"This call" means the request selected in Traffic. Otherwise name the target with `for /api/users`, `for https://api.example.com/v1/me`, `for operation GetUser` / `for mutation UpdateCart`, `matching /users\/\d+/`, or a wildcard like `*analytics*`. Join several changes with "and".

| You type | Rule |
| --- | --- |
| `change status of this call to 500` | Modify response status to 500 |
| `return not found for /v2/users` / `fail with rate limit` | Status 404 / 429 (names like unauthorized, forbidden, timeout, maintenance work) |
| `mock 401 for operation GetUser` | Mock a 401 without calling the server |
| `mock {"items":[]} for /api/cart` | Mock a 200 with that JSON |
| `set header "key1" to "val1"` | Set a response header |
| `set request header Authorization to "Bearer x"` | Set a request header |
| `remove header Cache-Control` | Remove a response header |
| `set query param page to 2 and limit to 50` / `set query to page=2&limit=50` | Set query parameters |
| `remove query param debug` | Remove a query parameter |
| `set field data.user.isPremium to true for query GetUserProfile` | JSON merge into the response |
| `set variable id to 42 for operation GetUser` | Patch GraphQL variables |
| `replace "USD" with "EUR"` | Find & replace in the response body |
| `delay /api/search by 3s` | Add latency |
| `block *analytics*` | Drop matching connections |
| `pause /api/checkout` / `breakpoint on the response of operation GetUser` | Breakpoint |
| `redirect https://api.example.com to staging.example.com` | Send requests to another host |

![Command box](docs/screenshots/command-box.png)

### iOS Simulator

Boot a simulator, open **Devices & Setup**, click **Set up**. Sieve runs `xcrun simctl keychain <udid> add-root-cert` and turns on the macOS system proxy (simulators share the Mac's network stack). Turning the system proxy off happens automatically when you quit Sieve.

### Android emulator

Start an emulator, open **Devices & Setup**, click **Set up**. Sieve:

1. runs `adb reverse tcp:9090 tcp:9090` and sets the device's global HTTP proxy to `127.0.0.1:9090`;
2. if the image allows `adb root` (any "Google APIs" image, i.e. without Play Store), installs the CA as a **system** certificate in a tmpfs overlay, including the Android 14+ Conscrypt APEX store, so all apps trust it without code changes. This lasts until the emulator reboots; click Set up again after a reboot.
3. on Play Store images (no root), copies the certificate to `Downloads/sieve-ca.crt` and opens Security settings so you can install it as a user CA.

Apps only trust **user** CAs if they opt in. Add this to your debug build:

```xml
<!-- res/xml/network_security_config.xml -->
<network-security-config>
  <debug-overrides>
    <trust-anchors>
      <certificates src="user" />
    </trust-anchors>
  </debug-overrides>
</network-security-config>
```

and `android:networkSecurityConfig="@xml/network_security_config"` on `<application>`.

**Remove proxy** clears the device proxy and the `adb reverse` mapping.

### Physical phones

Set the phone's Wi-Fi proxy to your Mac's IP and port 9090, then open `http://<mac-ip>:9090/ssl` on the phone to download the certificate. On iOS, enable full trust in Settings › General › About › Certificate Trust Settings.

### Access control

Only this Mac can use Sieve without asking. That covers localhost, iOS simulators and Android emulators set up through `adb reverse`. The first time any other device connects (for example a phone on Wi-Fi), Sieve holds its connections and asks you to **Allow** or **Deny** it. Your answer is remembered and can be changed in Devices & Setup › Access control, where you can also pre-approve an IP. Requests nobody answers are dropped after a minute.

Even allowed devices can't use Sieve to reach services on your Mac (`localhost`, `127.0.0.1`, the Mac's own IPs, or link-local addresses). Those requests get a 403.

### Server certificate checks

Sieve checks the real server's TLS certificate before forwarding a decrypted request, the same way your app would without Sieve. It trusts Node's standard root certificates plus your Mac's Keychain, so company CAs work too. If a check fails, Sieve refuses the request. The list shows it with a red **CERT** badge, and the inspector explains why (filter with `is:cert`). This stops someone on the network from intercepting the connection between your Mac and the server unnoticed.

For your own staging servers with self-signed certificates, click **Skip certificate checks for <host>** in the inspector, or list hosts (wildcards ok) under Devices & Setup › Proxy settings. Checks stay on for everything else.

### Certificate pinning

Apps that pin certificates will fail through any MITM proxy. Add those hosts to **Never decrypt** in Devices & Setup and their traffic is tunnelled untouched. Apple hosts are excluded by default.

## Development

```bash
npm test             # vitest: proxy engine, HTTPS MITM, rules, GraphQL, filters
npm run typecheck
npm run dev          # Vite dev server + Electron with live reload of the UI
```

Layout:

- `src/core/` — the proxy engine, independent of Electron: `proxy.ts` (HTTP, CONNECT/MITM, WebSocket, rule execution), `ca.ts` (root CA and per-host certificates), `rules.ts`, `graphql.ts`, `filter.ts`, `command.ts` (plain-English rule parser), `devices.ts` (simctl, adb, networksetup)
- `src/main/` — Electron main process, IPC and persistence
- `src/renderer/` — React UI
- `test/` — end-to-end tests that run real upstream servers through the proxy

## Roadmap

- Compose / repeat requests
- HTTP/2 to upstream servers
- Signed and notarized builds

# WinGo Analytics

Read-only Chrome Extension (Manifest V3) scaffold for collecting and analyzing publicly visible WinGo game data from the already-open Damaan Game website.

## Project Structure

```text
analytics-extension/
├── manifest.json
├── assets/
│   └── icons/
│       ├── icon16.png
│       ├── icon48.png
│       └── icon128.png
└── src/
    ├── background/
    │   └── service-worker.js     # MV3 background service worker & status coordinator
    ├── content/
    │   └── content-script.js     # Passive isolated-world stub on damansuperstar1.com
    ├── modules/
    │   ├── api-monitor.js        # API response monitoring scaffold
    │   ├── data-parser.js        # Data parsing & sensitive-key guardrails scaffold
    │   ├── local-storage.js      # Local chrome.storage.local wrapper & summary storage
    │   ├── result-matcher.js     # Historical result matching scaffold
    │   └── analytics.js          # Read-only analytics computation scaffold
    ├── shared/
    │   ├── constants.js          # Allowlisted hosts, storage keys, security blocklist
    │   └── message-types.js      # Internal runtime message identifiers
    └── popup/
        ├── popup.html            # Extension popup UI
        ├── popup.css             # Popup styles
        └── popup.js              # Popup state & status controller
```

## Permissions & Host Scope

- **`storage`**: Stores non-sensitive analytics metadata and future captured data locally via `chrome.storage.local`.
- **`host_permissions`**: Strictly restricted to:
  - `https://damansuperstar1.com/*`
  - `https://api.ar-lottery01.com/*`
  - `https://draw.ar-lottery01.com/*`

## Security Boundaries

- Read-only design; never modifies original API requests or responses.
- Never collects or stores authorization tokens, cookies, signatures, or account/wallet data.
- Does not automate betting or interact with wallet functionality.
- Does not bypass website security or access controls.

## Loading Unpacked in Chrome

1. Open `chrome://extensions` in Chrome.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select this repository root (`analytics-extension`).
4. Click the **WinGo Analytics** toolbar icon to open the popup status view.

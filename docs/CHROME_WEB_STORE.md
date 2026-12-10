# Publishing the chrome-pane Extension to the Chrome Web Store

## 1. Build the Store package

```sh
npm run ext:zip
```

This writes `dist/chrome-pane-extension-v<version>.zip` with:
- `manifest.json` cleaned of the dev `"key"` field (required by the Chrome Web Store)
- `background.js`, `popup.html`, `popup.js`, and `icons/icon{16,32,48,128}.png`

## 2. Chrome Web Store Dashboard fields

- **Single purpose:** Connects a user's local Chrome profile to the `chrome-pane` terminal viewer and CLI on the same machine via Native Messaging.
- **Privacy policy URL:** `https://github.com/jeffarese/chrome-pane/blob/main/PRIVACY.md`
- **Visibility:** Start with **Unlisted** (one-click install link, no Developer Mode warning, automatic updates) or **Public**.

### Permission justifications (copy into the CWS form)

- **`nativeMessaging`**: Connects exclusively to the local `com.chromepane.bridge` Native Messaging host installed by the user via `chrome-pane extension install`. No external servers are contacted.
- **`tabs`**: Required to list the user's open tabs in the terminal pane tab picker, open new tabs, focus a tab on user request, and close tabs when requested.
- **`debugger`**: Required to stream frames of a tab to the user's local terminal pane (`Page.startScreencast`), dispatch mouse and keyboard input (`Input.*`), and inspect the accessibility tree (`Accessibility.getFullAXTree`) when driven locally by the user or their local coding agent. Users can view attached tabs, detach all, or pause at any time from the extension popup.
- **`storage`**: Stores the user's optional profile label (for multi-profile routing) and pause state locally in `chrome.storage.local`.
- **`alarms`**: Periodically checks that the local Native Messaging port stays connected after browser restart or system sleep.

## 3. Wire the permanent Store ID after first upload

Once Chrome Web Store assigns the permanent 32-character Extension ID:
1. Set `STORE_EXTENSION_ID` in `src/extension.mjs` (or pass `chrome-pane extension install --store-id <id>`).
2. Re-run `chrome-pane extension install` so `allowed_origins` permits both the Store ID and local dev ID.

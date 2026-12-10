# Privacy Policy — chrome-pane Chrome Extension

**Effective date:** December 2026

The **chrome-pane** Chrome extension connects your browser to the `chrome-pane` command-line tool running locally on your own computer.

## Data collection

**We do not collect, transmit, sell, or store any user data on external servers.**

- The extension makes **zero network requests** to any remote server.
- All communication happens exclusively on your local machine over Chrome’s **Native Messaging** interface (`com.chromepane.bridge`) to the local `chrome-pane` bridge running under your OS user account (`0600` Unix sockets in `~/.local/state/chrome-pane/`).
- No analytics, telemetry, crash reporting, tracking, or advertising libraries are included.

## Permissions used

- **`nativeMessaging`**: Connects to the local `chrome-pane` Native Messaging host installed on your machine.
- **`tabs`**: Lists open tabs, opens/closes tabs, and switches focus when requested by your local `chrome-pane` terminal pane or CLI.
- **`debugger`**: Attaches Chrome’s DevTools Protocol to tabs you view or automate in `chrome-pane` (for rendering the tab in a terminal pane, sending keyboard/mouse input, and reading accessibility trees). Tabs are detached automatically when the pane closes or when you click **Detach all** / **Pause** in the extension popup.
- **`storage`**: Saves your local extension preferences (optional profile label and pause state) in `chrome.storage.local` on your machine.
- **`alarms`**: Keeps the local Native Messaging connection alive when Chrome resumes from sleep.

## User control

You can see every currently attached tab, detach all tabs immediately, pause the extension, or remove the Native Messaging host (`chrome-pane extension remove`) at any time.

## Contact

For questions or privacy concerns, open an issue at https://github.com/jeffarese/chrome-pane.

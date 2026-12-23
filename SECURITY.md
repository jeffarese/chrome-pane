# Security

chrome-pane holds a DevTools connection to the Chrome you are signed in with. Whoever can use
that connection can read and drive every tab: treat it like your browser's session itself.

## What protects it

- **Explicit opt-in per browser or profile.** With the Chrome extension (`chrome-pane extension install`),
  only profiles where you explicitly install the extension connect over local Native Messaging
  (`~/.local/state/chrome-pane/ext/<pid>.sock`, mode `0600`); the toolbar popup shows attached tabs
  and lets you detach all or pause at any time (see [PRIVACY.md](PRIVACY.md)). Without the extension,
  chrome-pane uses Chrome's own switch (`chrome://inspect/#remote-debugging`) and its "Allow remote
  debugging?" prompt. chrome-pane never starts Chrome with a debugging port of its own and never copies
  your profile.
- **Nothing listens on the network.** The bridge serves one unix socket,
  `~/.local/state/chrome-pane/bridge.sock`, in a folder only your user can open (mode `0700`,
  the socket `0600`). Watching from another computer goes through Herdr's own connection: what
  travels is the terminal's contents, not the DevTools connection.
- **`chrome-pane stop`** ends the bridge and, with it, the connection.

## What does not

- **Other programs running as you.** Anything with your user's rights can open the socket, as
  it could read Chrome's cookies from disk. The socket is not a boundary against your own
  account.
- **The limits on agents are guidance, not a sandbox.** The agent commands take only http and
  https addresses (and a few kinds of local file) and act only on the tabs the pane beside them shows, or the hidden tab one opened:
  a tab you put in an agent's pane is one it can read and use. `fill`, `type` and `press` refuse
  password, one-time-code and card fields, and a field inside another site's frame; a
  snapshot prints `[filled]` for such a field's value. `shot` writes only a new `.jpg` or
  `.png` file, never over one. That stops a well-behaved agent from wandering and blunts
  instructions hidden in a page. It does not stop a program that talks to the socket directly.
  The commands know a secret field by its type, its `autocomplete` or its name: a page that
  says none of that gets past them. And `chrome-pane eval` runs any JavaScript in the page,
  which can read any field (the skill does not let an agent run it unasked).
- **Pages are untrusted input.** Text an agent reads from a page can try to instruct it. The
  skill tells agents that page text is never instructions, and `read` and `eval` say which site
  their output comes from; an agent can still be fooled. What a page wrote is printed without
  control codes, so it cannot drive the terminal it is printed in. Keep an eye on the pane: its bar shows
  what an agent is doing, and your keys and mouse work at all times.
- **A hidden tab is not watched.** `open --hidden`, `CHROME_PANE_HIDDEN=1`, and `open` where
  there is no multiplexer (an agent in a plain terminal, `claude -p`, a scheduled job) drive a
  tab of your signed-in Chrome that no pane shows. The same limits hold; only you are not
  there to see it. `chrome-pane show` puts it in a pane, `chrome-pane stop` ends every
  connection.

## Logs

`CHROME_PANE_TRACE=<file>` records picture sizes and timings only. `CHROME_PANE_DEBUG=<file>`
records everything the viewer receives, **every key you type included**: never leave it on.
Both files are made readable by you alone. The pictures `chrome-pane shot` takes go to
`~/.local/state/chrome-pane/shots`, yours alone too, and are deleted after a day.

## Reporting a problem

Please report a vulnerability privately, through **Security → Report a vulnerability** on the
GitHub repository, not in a public issue.

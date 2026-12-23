# Changelog

## Unreleased

- Several tabs in one pane: `s` in the list of tabs (Ctrl+T), `chrome-pane a.com b.com` or
  `--tab` more than once shows up to six of Chrome's tabs together, each live, with a line over
  each. A click gives a tab the keyboard, Ctrl+N the next one; `⤢` shows one alone and all again,
  `×` takes one out. An agent gets a tab of its own with `open --beside <url>`, and `tab` lists
  the pane's tabs or picks the one it acts on. `close` takes only its tab out; `close --all`
  closes the pane. An agent whose tab you took out is told so, and acts on no other.
- A tab that needs you is marked, with what for: an agent asks something, the page stopped at a
  question, or it crashed (which left its last picture standing, with no word of it).
  `chrome-pane ask "Sign in, then press Done"` is new: it marks the tab and the terminal, and
  waits until you have. A refused password, code or card field asks by itself. A dot marks a tab
  whose title counts something new. The list and the tabs button show both, for tabs the pane
  does not show too, and so do Herdr's header and list (run `chrome-pane herdr` again).
- After Chrome restarts, the pane connects again by itself to all the tabs it had, in their order,
  and each agent has its own tab again. Say no to Chrome's prompt, and it asks no more until you
  press Enter.
- Less work: big replies go through the bridge without being parsed, changed pictures are found
  and packed several times faster, and nothing is drawn while no screen shows the pane. On a
  page with a 3,000-row table an agent's `find` and `snapshot` take about a third of the time.
  A client that stops reading no longer fills the bridge's memory.

- **No repeated “Allow remote debugging?” prompts & multi-profile Chrome Extension.**
  `chrome-pane extension install` installs a local Native Messaging host and pairs with the MV3
  extension in `extension/` (complete with icons, toolbar badge, and popup UI to name profiles,
  inspect/detach attached tabs, and pause/resume). Each enabled Chrome profile binds its own
  `ext/<pid>.sock` socket; `ExtHub` connects to all profiles simultaneously, discovers newly
  opened profiles live, and routes `--profile <name>` directly without reading `Local State` or
  spawning Chrome. Falls back to `DevToolsActivePort` when the extension is not active. Added
  `PRIVACY.md`, `docs/CHROME_WEB_STORE.md`, and `npm run ext:zip` for Chrome Web Store publishing.

- **EPERM / sandbox bridge protection.** The bridge now resolves its transport and probes
  `bridge.sock` before touching `bridge.pid` or unlinking the socket, and `ours()` treats
  `EPERM` as a live process, preventing sandboxed or non-FDA callers from clobbering a healthy
  bridge and triggering extra debugging prompts.

- **Dedicated Chrome window for panes.** New viewer tabs open in an unfocused dedicated Chrome
  window (`newWindow: true`, opt out with `--same-window` or `CHROME_PANE_SAME_WINDOW=1`) so
  switching tabs in your main Chrome window does not pause the pane.

- **Attach agents to an existing Chrome tab.** `chrome-pane attach [query | --active]` (and
  `open --tab <query>`) attaches to an already-open tab without creating a new one; `close`
  detaches without closing the user's tab.

- **Viewer auto-reconnect, pop-out, diagnostics, approval wait, and sessions.**
  - Viewers now stay open and auto-reconnect with backoff when Chrome restarts instead of exiting
    (`Enter` retries immediately).
  - `Ctrl+O` (and `chrome-pane bar popout`) brings the pane's tab to the foreground in real
    Chrome for native menus, file pickers, and autofill.
  - `chrome-pane doctor [--json]` checks Node, bridge/transport, extension, Chrome CDP,
    multiplexer, skills, and active panes.
  - Agent `open`/`attach` wait for Chrome approval (`CHROME_PANE_APPROVAL_WAIT`, default 45 s)
    instead of failing immediately.
  - `--session <name>` (or `CHROME_PANE_SESSION`) isolates parallel agents onto separate tabs.

- On a Mac, Herdr shows Chrome's round logo alone, without the white tile of Chrome.app's
  icon: `chrome-pane herdr` cuts it out into `icons/chrome-logo.png`.

- In Herdr, a pane says which terminal opened it, in a `chrome-pane.owner` label: a sessions
  list can show the pane with the session that asked for it.

- Heavy pages (Google Cloud Console and the like) no longer drop the connection: the bridge
  speaks plain, uncompressed WebSocket to Chrome, so a reply past 4 MB no longer ends it with
  1006. On macOS, the bridge brings Chrome to the front when its “Allow remote debugging?” prompt
  waits behind other windows, and the waiting message says to look for it. A pane resized or
  switched while it starts no longer races its own frames, and a `DevToolsActivePort` the
  process may not read is named in the error.

- Local files: type a path in the bar (`/Users/me/report.pdf`, `~/report.pdf`) and Chrome shows
  it, a PDF in its own viewer. `chrome-pane open <path>` does the same for an agent, but only for
  a file that exists and is of a kind Chrome shows (PDF, picture, HTML, text), followed through
  links to its real path; every other file: address is still refused.

- An agent can work with no pane: `chrome-pane open --hidden <url>` drives a hidden tab, a
  tab of the person's Chrome opened behind the others and shown in no pane, with every command
  as on a pane.
  `open` does that by itself where there is no multiplexer to open a pane in (Ghostty, kitty,
  `claude -p`), which used to be an error, and `CHROME_PANE_HIDDEN=1` makes it the default
  anywhere. A holder process (`chrome-pane hold`) keeps the tab as a pane's viewer would: it
  answers dialogs, follows a page into a tab it opens, and knows the answer to a sent form.
  `chrome-pane show` opens the hidden tab in a pane for the person, and the holder steps aside;
  `close` closes the tab, and an unused one closes after 30 minutes
  (`CHROME_PANE_HIDDEN_IDLE`). `shot` takes a screenshot there, since Chrome draws no frames of
  a background tab. A pane the person sees comes before a hidden tab.
- `chrome-pane close` quits the pane of the agent's tab, as Ctrl+Q in it would, and the tab
  stays open in Chrome. The skill tells agents to close the pane when the task is done, unless
  the user is using it or the next step is theirs.
- The pane's bar is a browser's toolbar. It is drawn in the terminal's own colours instead of
  reverse video. Back and forward are dim when there is nowhere to go, reload is stop while the
  page loads, and the mouse over a button says what it does. The address is a field that opens
  selected and is edited with the arrows, Home, End and the word keys; the site stands out in
  it and `https://` is left out. The number of Chrome's tabs is a button that lists them, and a
  dialog or a reload that would send a form again has buttons for its answers. A narrow pane
  drops the key hints before it cuts the address.
- `chrome-pane bar` prints what the bar says as JSON, and `chrome-pane bar <action>` does one of
  its actions (`back`, `forward`, `reload`, `stop`, `go <address>`, `tabs`, `dialog-ok`…) with
  no pane to click in; `--in` names another terminal's pane.
- In Herdr, the pane's header can draw the controls with the app's own buttons and text field,
  and the viewer then draws no bar. `chrome-pane herdr` installs a pane header (`chrome-pane`)
  for a layout to use, and `chrome-pane herdr --into <mod>` gives a header mod of your own the
  piece that draws them. `--bar` keeps the viewer's own bar.
- With that header, Chrome's tabs are a list the app draws over the window (`chrome-pane-tabs`),
  from the header's tabs button or Ctrl+T in the pane: type to find a tab, Enter or a click
  shows it, × closes it in Chrome after asking, and what was typed opens in a new tab. The
  header's buttons are all on its left, clear of the buttons a header shows on hover.
- `chrome-pane bar show <id>`, `close-tab <id>` and `new [address]` act on Chrome's other
  tabs, by the ids of `chrome-pane tabs --json`.
- In Rex and Tern, as in Herdr: an agent's `chrome-pane open` (or `--pane`) opens the viewer as
  a pane beside the caller, in the same tab, and later commands from that tab use it. Each
  multiplexer is asked in its own words (`rex split`, `tern split`, `hc run`), through one
  adapter each in `src/hosts.mjs`. `CHROME_PANE_HOST` says which one when a terminal is inside
  two.
- A reload no longer sends a form again unasked. Chrome reloads the answer to a sent form (a
  payment, an order) by sending the form again, and does not ask when the reload comes through
  the debugging connection. Ctrl+R and ↻ in the pane now ask first, and an agent's `reload`
  refuses unless it is `reload --resend`.
- Alt+← and Alt+→ in a field that is being typed in move by a word, as Option and an arrow do
  on a Mac, instead of going back and forward out of a half-filled form.
- A snapshot no longer lists the options of a list that is out of view.
- A benchmark (`bench/`): agents do eight browser tasks on a made-up shop with chrome-pane,
  Claude in Chrome, cua, agent-browser and terminal-browser, and the shop's server checks each
  outcome. `--latency <ms>` makes the shop answer late, as a real server does. The README has
  the figures of 25 November 2026. It reports time, tokens,
  cost and failures by method, task and tool, and compares two runs. `bench/micro.mjs` times
  chrome-pane's own commands with no model.
- Agents get a task done in fewer commands, and each command is faster. On the benchmark
  (Opus 5.5 at low effort, 8 tasks) the median run went from 11.5 s and 36k input tokens in 5
  model calls to 7.8 s and 23k in 3, still with every run passing:
  - A control can be named instead of given by its ref (`click "Next"`,
    `fill "Email" ada@example.com`) when no other control has the name; a `batch` written
    with names goes on across pages. A name two controls have is refused with the list of
    them and what each is under, and a click takes a control's whole name, never a part of it.
  - An action is over when the page has taken it in: the page it loads, the answers it asked
    the network for (8 s at most; less for other sites') and the changes those make, instead
    of a fixed 350 ms. A click takes about 0.27 s, and one on "Generate report" comes back
    with the report.
    Tried on real sites (GitHub, Wikipedia, YouTube, Amazon, MDN, Bootstrap's docs), the
    wait learned what a test site on this computer does not show: a box that fades in or out
    is a change still going on; what a page asks for once it has its answer (GitHub fetches
    the issues of a list ahead) is waited for 0.7 s, not 8; nor are a worker's own script, an
    extension's requests, or those of the page before this one.
  - What an action prints is its outcome: the page's new text too, not only its controls and
    messages, and `dialog accept|dismiss` prints what the page did with the answer. A dialog
    or a list of suggestions that appears comes with the controls it holds.
  - Controls a page makes of plain elements, with no role for assistive tools, are listed as
    `clickable`.
  - `find` gives a table's cell with its row, a named section with its controls, and
    look-alikes with what each is under.
  - A command whose reader stops early (`| head -3`) no longer stops halfway through its
    actions.
  - The skill no longer asks for `chrome-pane done` at the end (the bar clears itself after
    5 s), and tells agents to join commands with `&&` and to trust what an action prints.
- The README shows the pane in Rex and in Tern (`docs/demo/hosts.sh` takes those pictures, each
  on a throwaway copy of the app), and its Install section goes step by step: the PATH an agent
  needs, a first try, what each terminal needs, updating, removing, and the messages a first
  start can give.

## 0.1.0

First release.

- A viewer for a tab of your own Chrome in any terminal that draws kitty graphics: mouse, keys,
  paste, an address bar, a list of tabs, page dialogs.
- One DevTools connection, approved once in Chrome, shared by every viewer and command over a
  unix socket.
- In Herdr: opens as a pane of the tab it is called from, listed with the agents as Chrome, on
  every computer showing that tab.
- Frames sent pixel for pixel, only the cells that changed, at half size while the whole page
  moves, and never faster than the screens showing the pane take them: each screen says when
  it has drawn a picture, and one that lost the page's picture is sent it again.
- The pane's bar says what an agent is doing in it. Herdr is not told the pane is working:
  it reads a full-screen program whose turn has ended by scrolling it, which moved the page
  and left it black.
- The agent commands refuse to write into password, one-time-code and card fields, open only
  web addresses, and print what a page wrote without its control codes.
- Commands for agents (`open`, `snapshot`, `find`, `read`, `click`, `fill`, `select`, `wait`,
  `batch`, `shot`...) that answer in a few lines of text, and a skill that teaches them, for
  Claude Code and Codex.

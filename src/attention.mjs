// Which tabs need the person, and why: pure, so that it can be tested without a browser.
//
// Two degrees. A tab that *needs* someone cannot go on by itself: an agent asked for the person
// (a password to type, a purchase to confirm), the page stopped at a question, the page crashed.
// A tab with *news* only has something new to see, as its title says the way mail and chat do.

// An agent answers the question its own click brought up within seconds: only one that stays is
// the person's to answer.
const AGENT_ANSWERS = 15000, SOON = 3000;
// Someone who was using the tab this shortly before a question came up is looking at it.
const LOOKING = 5000;

/**
 * How many unread things a page's title counts: "(3) Inbox", "Inbox (3) - me", "[2] Chat", or
 * one for the mark some put in front ("• general", "* general"). 0 when it counts none.
 */
export function unread(title) {
  const s = String(title ?? '').trim();
  const m = /^[([](\d{1,5})\+?[)\]]/.exec(s) ?? /^[^-–—|·]{1,40}\((\d{1,5})\+?\)/.exec(s);
  if (m) return Number(m[1]);
  return /^[•●*!]\s/.test(s) ? 1 : 0;
}

/**
 * What a tab needs the person for, the most pressing first, or null:
 * { kind: 'dialog' | 'crash' | 'ask', text, at }. `s`: { dialog: { type, message, at },
 * crashedAt, ask: { text, at } }, each absent or null when it is not so.
 */
export function needOf(s) {
  if (s.dialog) return { kind: 'dialog', text: `${s.dialog.type}: ${s.dialog.message}`, at: s.dialog.at ?? 0 };
  if (s.crashedAt) return { kind: 'crash', text: 'This page crashed', at: s.crashedAt };
  if (s.ask?.text) return { kind: 'ask', text: s.ask.text, at: s.ask.at ?? 0 };
  return null;
}

/** Whether the person has not turned to the tab since the need came up. `usedAt`: when they last used it. */
export function unseen(need, usedAt = 0) {
  return Boolean(need) && usedAt < need.at - (need.kind === 'dialog' ? LOOKING : 0);
}

/**
 * Whether to call the person from wherever they are (Herdr marks the pane, and may play a
 * sound), not only to mark the tab in the pane. A question waits a moment first: whoever
 * brought it up, an agent above all, usually answers it.
 */
export function calls(need, usedAt, agentAt, now = Date.now()) {
  if (!unseen(need, usedAt)) return false;
  if (need.kind === 'ask') return true;
  if (need.kind === 'crash') return false;
  return now - need.at > (need.at - (agentAt ?? 0) < AGENT_ANSWERS ? AGENT_ANSWERS : SOON);
}

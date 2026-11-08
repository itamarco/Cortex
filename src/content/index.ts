// Content script — entry point. Runs on github.com; activates on PR pages.
// Mounts the chat sidebar, tracks the last diff selection, and bridges asks to the
// background worker. With a selection, questions are about that code; without one,
// they're about the whole PR.

import {
  PORT_NAME,
  type BackgroundToContent,
  type ContentToBackground,
  type OpenHelpMessage,
} from '../shared/messages'
import type { AskRequest } from '../shared/types'
import { captureSelection, type SelectionContext } from './selection'
import { loadThread, saveThread } from '../shared/persistence'
import { DOCK_SELECTOR, DockPanel } from './dock/dock-panel'

// Presence marker: load signal + double-injection guard (visible to page context).
if (!document.documentElement.dataset.ycraLoaded) {
  document.documentElement.dataset.ycraLoaded = '0.0.0'
}

let currentDock: DockPanel | null = null
// The last real diff selection — remembered so Ask still works after the user clicks into
// the dock (which moves the browser selection off the diff). Cleared via the dock's ✕.
let lastSelection: SelectionContext | null = null

/** Parse "owner/repo" + PR number from a /pull/ URL, or null if not a PR page. */
function parsePr(): { repo: string; prNumber: number } | null {
  const m = location.pathname.match(/^\/([^/]+\/[^/]+)\/pull\/(\d+)/)
  return m ? { repo: m[1], prNumber: Number(m[2]) } : null
}

export function selectionLabel(s: SelectionContext): string {
  return s.file
    ? `${s.file}${s.lineRange ? ` :${s.lineRange[0]}-${s.lineRange[1]}` : ''}`
    : `${s.selectedCode.length} chars selected`
}

function showSelection(dock: DockPanel, s: SelectionContext | null): void {
  dock.setSelection(s ? { label: selectionLabel(s), code: s.selectedCode } : null)
}

/** Send one ask over a fresh port and stream the reply into the dock. */
function ask(request: AskRequest, dock: DockPanel, display?: string, ref?: string): void {
  const id = crypto.randomUUID()
  const port = chrome.runtime.connect({ name: PORT_NAME })
  let settled = false

  dock.startAnswer(request.question, display, ref)

  port.onMessage.addListener((msg: BackgroundToContent) => {
    if (msg.id !== id) return
    switch (msg.type) {
      case 'META':
        dock.showRedactionNotice(msg.redactedSecrets)
        break
      case 'CHUNK':
        dock.appendText(msg.delta)
        break
      case 'DONE':
        settled = true
        dock.finishAnswer()
        port.disconnect()
        break
      case 'ERROR':
        settled = true
        dock.showError(msg.message)
        port.disconnect()
        break
    }
  })

  port.onDisconnect.addListener(() => {
    if (!settled) dock.showError('Connection to the extension was lost. Try again.')
  })

  const message: ContentToBackground = { type: 'ASK', id, request }
  port.postMessage(message)
}

/** Ask a question — about the selected code if there is a selection, else the whole PR
 *  (the background attaches every file's diff for whole-PR asks). */
function onSubmit(dock: DockPanel, question: string): void {
  const pr = parsePr()
  if (!pr) {
    dock.showError('Open a pull request to ask about it.')
    return
  }
  const s = lastSelection
  if (!s) {
    ask(
      {
        question,
        context: { repo: pr.repo, prNumber: pr.prNumber },
        history: dock.getHistory(),
        mode: 'summary',
      },
      dock,
      undefined,
      'whole PR',
    )
    return
  }
  ask(
    {
      question,
      context: {
        repo: pr.repo,
        prNumber: pr.prNumber,
        file: s.file,
        lineRange: s.lineRange,
        selectedCode: s.selectedCode,
        language: s.language,
      },
      history: dock.getHistory(),
    },
    dock,
    undefined,
    selectionLabel(s),
  )
}

/** Instruction for the "Where to start?" quick action (the background attaches all diffs). */
export const WHERE_TO_START_INSTRUCTION =
  'I am about to review this pull request. Tell me where to start, grounded only in the ' +
  'provided diffs and PR description. Structure the answer as:\n\n' +
  '**In one line** — what this PR does.\n\n' +
  '**Reading order** — a numbered list of the changed files to read, most foundational first ' +
  '(types/models/core logic before callers, wiring and UI; tests next to what they cover). ' +
  'Each item: `path` — one short line on why to read it at that point and what to look for.\n\n' +
  '**Skim / skip** — one line listing trivial files (lockfiles, generated code, pure ' +
  'formatting, renames) that need little attention.\n\n' +
  'Be concise.'

/** "Where to start?" — a suggested file reading order for the whole PR. */
function onWhereToStart(dock: DockPanel): void {
  const pr = parsePr()
  if (!pr) {
    dock.showError('Open a pull request first.')
    return
  }
  ask(
    {
      question: WHERE_TO_START_INSTRUCTION,
      context: { repo: pr.repo, prNumber: pr.prNumber },
      history: dock.getHistory(),
      mode: 'summary',
    },
    dock,
    'Where to start?',
  )
}

/** Create the dock and wire its (PR-agnostic) callbacks. Per-PR state — the persisted
 *  thread — is bound separately in `syncToPr`. */
function buildDock(): DockPanel {
  const dock = new DockPanel()
  dock.onSubmit = (question) => onSubmit(dock, question)
  dock.onWhereToStart = () => onWhereToStart(dock)
  dock.onClearSelection = () => {
    lastSelection = null
  }
  dock.onHelp = () => void chrome.runtime.sendMessage({ type: 'OPEN_HELP' } satisfies OpenHelpMessage)
  showSelection(dock, lastSelection)
  return dock
}

// ── Per-PR thread persistence ──────────────────────────────────────────
type Pr = { repo: string; prNumber: number }
let currentPr: Pr | null = null
let saveTimer: ReturnType<typeof setTimeout> | undefined
let pendingSave: (() => void) | null = null

const samePr = (a: Pr, b: Pr): boolean => a.repo === b.repo && a.prNumber === b.prNumber

/** Run any debounced save now (before a navigation swaps the thread, or on page hide). */
function flushSave(): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = undefined
  const run = pendingSave
  pendingSave = null
  run?.()
}

/** Persist the dock's thread for `pr`. Committed changes (`immediate`) save now; draft typing
 *  is debounced so we don't write storage on every keystroke. */
function persistThread(dock: DockPanel, pr: Pr, immediate: boolean): void {
  if (saveTimer) clearTimeout(saveTimer)
  const run = (): void => {
    saveTimer = undefined
    pendingSave = null
    void saveThread(pr.repo, pr.prNumber, dock.getThread()).catch(() => {})
  }
  pendingSave = run
  if (immediate) run()
  else saveTimer = setTimeout(run, 500)
}

/** Mount/tear down the dock and swap the persisted thread as the URL changes — including SPA
 *  navigation between PRs (where the same dock instance is reused). */
function syncToPr(): void {
  const pr = parsePr()
  if (!pr) {
    flushSave()
    if (currentDock) currentDock.unmount()
    else document.querySelector(DOCK_SELECTOR)?.remove()
    currentDock = null
    currentPr = null
    return
  }
  if (currentDock && currentPr && samePr(currentPr, pr)) return // same PR — nothing to swap

  flushSave() // persist the outgoing PR before we rebind

  const freshBuild = !currentDock
  if (!currentDock) {
    currentDock = buildDock()
    currentDock.mount()
  }
  const dock = currentDock
  currentPr = pr
  dock.onThreadChange = (immediate) => persistThread(dock, pr, immediate)
  void loadThread(pr.repo, pr.prNumber)
    .then((saved) => {
      if (!currentPr || !samePr(currentPr, pr)) return // navigated again before this resolved
      if (saved) dock.restoreThread(saved)
      else if (!freshBuild) dock.newThread() // clear a previous PR's thread (fresh dock is empty)
    })
    .catch(() => {
      if (currentPr && samePr(currentPr, pr) && !freshBuild) dock.newThread()
    })
}

// Track the last diff selection once, document-wide, and show it in the sidebar.
// Ignore non-diff selections (e.g. when the user is typing in the dock) so the
// remembered diff anchor survives.
document.addEventListener('selectionchange', () => {
  const sel = captureSelection()
  if (!sel) return
  lastSelection = sel
  if (currentDock) showSelection(currentDock, sel)
})

// Mount now and on GitHub's client-side navigations (SPA — no full reload). syncToPr swaps
// the persisted thread when the PR changes.
syncToPr()
for (const evt of ['turbo:render', 'pjax:end', 'popstate']) {
  window.addEventListener(evt, () => syncToPr())
}
// Flush a debounced draft save before the page goes away (full navigation / close).
window.addEventListener('pagehide', () => flushSave())

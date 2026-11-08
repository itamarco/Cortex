// Cortex dock — a style-isolated chat sidebar pinned to the right of the PR page, just below
// GitHub's sticky header. Resizable (width + height, persisted); falls back to a bottom bar on
// narrow screens.
//
// NOT a custom element: content scripts run in an isolated world where
// `customElements` is null, so we use a plain <div> host with an attached open
// shadow root. It inherits GitHub's Primer theme tokens (adapts to light/dark
// automatically). Every status pairs colour with an icon + label (color-blind safe).

import { marked } from 'marked'
import DOMPurify from 'dompurify'
import type { ChatMessage } from '../../shared/types'
import type { StoredTurn, ThreadState } from '../../shared/persistence'
import { icon } from './icons'

marked.setOptions({ gfm: true, breaks: true })

/** Escape user text (questions are shown verbatim in the conversation thread). */
function escapeHtml(s: string): string {
  const map: Record<string, string> = {
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }
  return s.replace(/[&<>"']/g, (c) => map[c])
}

/** Attribute used to find/dedupe the dock host in the page DOM. */
export const DOCK_SELECTOR = '[data-ycra-dock]'
/** chrome.storage.local key for the user's sidebar size. */
export const SIZE_KEY = 'dock:size'
/** Below this viewport width the sidebar becomes a bottom bar. */
export const NARROW_PX = 720

const DEFAULT_WIDTH = 420
const MIN_WIDTH = 300
const MIN_HEIGHT = 240
/** Gap kept between the sidebar and the bottom of the viewport. */
const BOTTOM_GAP = 12

/** What the dock shows for the current diff selection. */
export interface SelectionView {
  /** e.g. "src/a.ts :10-14". */
  label: string
  /** The selected code itself (previewed in the sidebar). */
  code: string
}

/** Bottom edge (px) of GitHub's fixed/sticky bars at the top of the viewport — the global
 *  header and the sticky PR header — so the sidebar starts just under them. Only wide bars
 *  count (≥ half the viewport), so sticky per-file diff headers don't push it down. */
export function measureTopOffset(exclude?: Element): number {
  const vw = window.innerWidth
  const limit = window.innerHeight * 0.4
  let top = 0
  for (let i = 0; i < 4; i++) {
    const y = top + 1
    if (y > limit) break
    let found = 0
    for (const x of [vw * 0.3, vw * 0.5]) {
      for (const el of document.elementsFromPoint?.(x, y) ?? []) {
        if (exclude && (el === exclude || exclude.contains(el))) continue
        for (let n: Element | null = el; n && n !== document.body; n = n.parentElement) {
          const pos = getComputedStyle(n).position
          if (pos !== 'fixed' && pos !== 'sticky') continue
          const r = n.getBoundingClientRect()
          if (r.top <= y && r.bottom > top && r.width >= vw * 0.5 && r.bottom <= limit) {
            found = Math.max(found, r.bottom)
          }
        }
      }
    }
    if (found <= top) break
    top = found
  }
  return Math.round(top)
}

const STYLES = `
  :host {
    /* Inherit GitHub's Primer tokens (new + legacy fallbacks) → native light/dark. */
    --bg: var(--bgColor-default, var(--color-canvas-default, #ffffff));
    --bg-muted: var(--bgColor-muted, var(--color-canvas-subtle, #f6f8fa));
    --bg-inset: var(--bgColor-inset, var(--color-canvas-inset, #f6f8fa));
    --fg: var(--fgColor-default, var(--color-fg-default, #1f2328));
    --fg-muted: var(--fgColor-muted, var(--color-fg-muted, #59636e));
    --border: var(--borderColor-default, var(--color-border-default, #d1d9e0));
    --border-muted: var(--borderColor-muted, var(--color-border-muted, #d8dee4));
    --accent: var(--fgColor-accent, var(--color-accent-fg, #0969da));
    --success: var(--fgColor-success, var(--color-success-fg, #1a7f37));
    --danger: var(--fgColor-danger, var(--color-danger-fg, #d1242f));
    --attention: var(--fgColor-attention, var(--color-attention-fg, #9a6700));
    --cortex: #6b5cf6;        /* Cortex brand accent — used sparingly */
    --cortex-on: #ffffff;
    --mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;

    /* Sidebar geometry — set from script (top offset, user size). */
    --top: 0px;
    --w: ${DEFAULT_WIDTH}px;
    --h: calc(100vh - var(--top) - ${BOTTOM_GAP}px);

    position: fixed; z-index: 2147483646;
    top: var(--top); right: 0; width: var(--w); height: var(--h);
    max-height: calc(100vh - var(--top));
    font: 13px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    color: var(--fg);
  }
  :host([collapsed]) {
    top: auto; bottom: 16px; right: 16px; width: auto; height: auto;
  }

  .panel {
    position: relative; height: 100%; box-sizing: border-box;
    display: flex; flex-direction: column;
    background: var(--bg);
    border: 1px solid var(--border); border-right: none; border-radius: 10px 0 0 10px;
    box-shadow: -8px 0 28px rgba(0,0,0,.14);
    animation: slide .18s cubic-bezier(.2,.7,.3,1);
  }
  @keyframes slide { from { transform: translateX(8px); opacity: 0 } to { transform: none; opacity: 1 } }

  /* ── resize handles ───────────────────────────────────────────────── */
  .rz { position: absolute; z-index: 2; touch-action: none; }
  .rz-w { left: -4px; top: 10px; bottom: 10px; width: 8px; cursor: ew-resize; }
  .rz-h { left: 10px; right: 0; bottom: -4px; height: 8px; cursor: ns-resize; }
  .rz-wh { left: -5px; bottom: -5px; width: 14px; height: 14px; cursor: nesw-resize; }
  .rz-w:hover, .rz-w.active { background: linear-gradient(90deg, transparent 3px, var(--cortex) 3px, var(--cortex) 5px, transparent 5px); }
  .rz-h:hover, .rz-h.active { background: linear-gradient(0deg, transparent 3px, var(--cortex) 3px, var(--cortex) 5px, transparent 5px); }

  /* ── header ───────────────────────────────────────────────────────── */
  .header {
    display: flex; align-items: center; gap: 8px; flex: none;
    padding: 8px 10px 8px 14px; user-select: none;
    background: var(--bg-muted); border-bottom: 1px solid var(--border);
    border-radius: 10px 0 0 0;
    border-top: 2px solid var(--cortex);
  }
  .brand { display: flex; align-items: center; gap: 8px; }
  .mark { display: grid; place-items: center; color: var(--cortex); }
  .wordmark { font-weight: 700; letter-spacing: .14em; font-size: 12px; text-transform: uppercase; }
  .spacer { flex: 1 }
  .iconbtn {
    display: grid; place-items: center; width: 26px; height: 26px;
    border: 1px solid transparent; border-radius: 6px;
    background: none; color: var(--fg-muted); cursor: pointer; padding: 0;
  }
  .iconbtn:hover { background: var(--bg-inset); color: var(--fg); }
  .newthread {
    font: inherit; font-size: 11px; font-weight: 600; color: var(--fg-muted);
    background: none; border: 1px solid var(--border); border-radius: 6px;
    padding: 3px 9px; cursor: pointer;
  }
  .newthread:hover { background: var(--bg-inset); color: var(--fg); border-color: var(--fg-muted); }
  .newthread[hidden] { display: none }

  /* ── launcher (collapsed state) ───────────────────────────────────── */
  .launcher {
    display: none;
    width: 48px; height: 48px; padding: 0;
    border-radius: 50%; place-items: center; cursor: pointer;
    background: var(--cortex); color: var(--cortex-on);
    border: 1px solid color-mix(in srgb, var(--cortex) 70%, #000);
    box-shadow: 0 4px 14px rgba(0,0,0,.28);
  }
  .launcher:hover { background: color-mix(in srgb, var(--cortex) 88%, #000) }
  :host([collapsed]) .launcher { display: grid }
  :host([collapsed]) .panel { display: none }

  /* ── selection context ────────────────────────────────────────────── */
  .context { flex: none; padding: 10px 12px; border-bottom: 1px solid var(--border); }
  .sel {
    border: 1px solid color-mix(in srgb, var(--cortex) 55%, var(--border));
    border-left: 3px solid var(--cortex); border-radius: 8px;
    background: color-mix(in srgb, var(--cortex) 6%, var(--bg));
    overflow: hidden;
  }
  .sel[hidden], .no-sel[hidden] { display: none }
  .sel-head { display: flex; align-items: center; gap: 6px; padding: 5px 6px 5px 9px; }
  .sel-tag {
    font: 700 10px/1 var(--mono); letter-spacing: .06em; text-transform: uppercase;
    color: var(--cortex); flex: none; display: inline-flex; align-items: center; gap: 4px;
  }
  .sel-label {
    flex: 1; min-width: 0; font-family: var(--mono); font-size: 11px; color: var(--fg);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: rtl; text-align: left;
  }
  .sel-clear {
    flex: none; display: grid; place-items: center; width: 22px; height: 22px; padding: 0;
    border: none; border-radius: 5px; background: none; color: var(--fg-muted); cursor: pointer;
  }
  .sel-clear:hover { color: var(--fg); background: var(--bg-inset) }
  .sel-code {
    margin: 0; padding: 6px 9px; max-height: 110px; overflow: auto;
    font: 11px/1.45 var(--mono); white-space: pre; color: var(--fg);
    background: var(--bg-inset); border-top: 1px solid var(--border-muted);
  }
  .no-sel { display: flex; align-items: center; gap: 7px; font-size: 12px; color: var(--fg-muted); }
  .no-sel b { color: var(--fg); font-weight: 600 }

  /* ── conversation ─────────────────────────────────────────────────── */
  .answer { flex: 1; min-height: 0; padding: 12px 14px; overflow-y: auto; word-break: break-word; }
  .answer.placeholder { color: var(--fg-muted) }
  .status-row { display: flex; align-items: center; gap: 8px; }
  .status-row.error { color: var(--danger) }
  .status-row .icon { flex: none }

  .answer > :first-child { margin-top: 0 }
  .answer > :last-child { margin-bottom: 0 }
  .answer p, .answer ul, .answer ol, .answer pre, .answer blockquote { margin: 0 0 8px }
  .answer ul, .answer ol { padding-left: 20px }
  .answer h1, .answer h2, .answer h3, .answer h4 { font-size: 14px; margin: 10px 0 4px }
  .answer pre { background: var(--bg-inset); border: 1px solid var(--border-muted); border-radius: 6px; padding: 10px; overflow-x: auto }
  .answer code { font-family: var(--mono); font-size: 12px }
  .answer :not(pre) > code { background: var(--bg-inset); padding: 1px 5px; border-radius: 5px }
  .answer pre code { background: none; padding: 0 }
  .answer a { color: var(--accent) }
  .answer blockquote { border-left: 3px solid var(--border); padding-left: 10px; color: var(--fg-muted) }

  .turn-q {
    font-weight: 600; color: var(--fg); white-space: pre-wrap; word-break: break-word;
    padding-top: 10px; margin-top: 10px; border-top: 1px solid var(--border-muted);
  }
  .turn-q:first-child { padding-top: 0; margin-top: 0; border-top: none; }
  .turn-q::before {
    content: "You"; margin-right: 6px;
    font: 600 10px/1 var(--mono); text-transform: uppercase; letter-spacing: .06em; color: var(--cortex);
  }
  .turn-ref {
    display: block; margin-top: 3px; font: 400 11px/1.4 var(--mono); color: var(--fg-muted);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .turn-a { margin-top: 6px }

  .answer-actions { display: flex; gap: 6px; padding: 0 12px 6px; flex: none; }
  .answer-actions[hidden] { display: none }
  .answer-actions .flash { font-size: 11px; color: var(--success); display: inline-flex; align-items: center; gap: 4px }
  .redaction-notice {
    display: flex; align-items: center; gap: 7px; margin: 8px 12px 0; flex: none;
    padding: 7px 11px; font-size: 12px; border-radius: 8px;
    color: var(--attention);
    background: color-mix(in srgb, var(--attention) 10%, transparent);
    border: 1px solid color-mix(in srgb, var(--attention) 35%, transparent);
  }
  .redaction-notice[hidden] { display: none }
  .redaction-notice .icon { flex: none }
  .redaction-notice b { color: var(--fg) }
  .link-btn {
    display: inline-flex; align-items: center; gap: 5px;
    font: inherit; font-size: 11px; color: var(--fg-muted);
    background: none; border: 1px solid transparent; border-radius: 6px;
    padding: 3px 8px; cursor: pointer;
  }
  .link-btn:hover { background: var(--bg-inset); color: var(--fg) }
  .link-btn .icon { flex: none }

  /* ── composer ─────────────────────────────────────────────────────── */
  .composer { flex: none; display: flex; flex-direction: column; gap: 8px; padding: 10px 12px 12px; border-top: 1px solid var(--border); }
  textarea {
    resize: none; min-height: 38px; max-height: 160px;
    padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px;
    font: inherit; color: var(--fg); background: var(--bg);
  }
  textarea::placeholder { color: var(--fg-muted) }
  textarea:focus { outline: 2px solid color-mix(in srgb, var(--cortex) 55%, transparent); outline-offset: -1px; border-color: var(--cortex) }
  .actions { display: flex; align-items: center; gap: 8px; }
  .actions .hint { font-size: 11px; color: var(--fg-muted); margin-left: auto }
  .btn {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 6px 12px; border-radius: 8px; font: inherit; font-size: 12px; font-weight: 600;
    cursor: pointer; border: 1px solid var(--border); background: var(--bg); color: var(--fg);
  }
  .btn:hover { background: var(--bg-inset) }
  .btn:disabled { opacity: .55; cursor: default }
  .btn.ask {
    background: var(--cortex); color: var(--cortex-on);
    border-color: color-mix(in srgb, var(--cortex) 70%, #000);
  }
  .btn.ask:hover { background: color-mix(in srgb, var(--cortex) 88%, #000) }
  .btn .icon { flex: none }

  .spinner .icon { animation: spin .7s linear infinite }
  @keyframes spin { to { transform: rotate(360deg) } }

  /* ── narrow screens: bottom bar ───────────────────────────────────── */
  @media (max-width: ${NARROW_PX}px) {
    :host(:not([collapsed])) { top: auto; left: 0; right: 0; bottom: 0; width: auto; height: auto; max-height: 70vh; }
    .panel { border-radius: 0; border-right: 1px solid var(--border); box-shadow: 0 -8px 28px rgba(0,0,0,.16); }
    .header { border-radius: 0 }
    .answer { min-height: 68px; max-height: 240px }
    .rz { display: none }
  }
`

const EMPTY_TEXT = 'Highlight code in the diff to ask about it, or ask anything about the whole PR.'

const TEMPLATE = `
  <style>${STYLES}</style>
  <button class="launcher" type="button" aria-label="Open Cortex review assistant" title="Open Cortex">${icon('logo', 22)}</button>
  <div class="panel">
    <div class="rz rz-w" title="Drag to resize width"></div>
    <div class="rz rz-h" title="Drag to resize height"></div>
    <div class="rz rz-wh" title="Drag to resize"></div>
    <div class="header">
      <div class="brand">
        <span class="mark">${icon('logo', 18)}</span>
        <span class="wordmark">Cortex</span>
      </div>
      <span class="spacer"></span>
      <button class="newthread" type="button" title="Clear the conversation and start a new thread" aria-label="New thread" hidden>New</button>
      <button class="iconbtn help" type="button" title="What can Cortex do? — open the features page" aria-label="Features &amp; help">${icon('help', 16)}</button>
      <button class="iconbtn toggle" type="button" title="Hide" aria-label="Hide">${icon('x', 16)}</button>
    </div>
    <div class="context">
      <div class="sel" hidden>
        <div class="sel-head">
          <span class="sel-tag">${icon('code', 12)} Selected</span>
          <span class="sel-label"></span>
          <button class="sel-clear" type="button" title="Clear selection — ask about the whole PR" aria-label="Clear selection">${icon('x', 13)}</button>
        </div>
        <pre class="sel-code"></pre>
      </div>
      <div class="no-sel">${icon('list', 14)}<span>No code selected — asking about the <b>whole PR</b>.</span></div>
    </div>
    <div class="redaction-notice" hidden></div>
    <div class="answer placeholder">${EMPTY_TEXT}</div>
    <div class="answer-actions" hidden>
      <button type="button" class="link-btn copy-answer" title="Copy the answer to the clipboard">${icon('copy', 13)} Copy</button>
      <span class="flash"></span>
    </div>
    <div class="composer">
      <textarea placeholder="Ask about this PR…" rows="2"></textarea>
      <div class="actions">
        <button type="button" class="btn start" title="Suggest the order to read this PR's files">${icon('compass', 14)} Where to start?</button>
        <span class="hint">Enter ↵ to send</span>
        <button type="button" class="btn ask">${icon('sparkles', 14)} Ask</button>
      </div>
    </div>
  </div>
`

type DisplayTurn = StoredTurn

export class DockPanel {
  readonly host: HTMLElement
  onSubmit: ((question: string) => void) | null = null
  onWhereToStart: (() => void) | null = null
  onClearSelection: (() => void) | null = null
  onHelp: (() => void) | null = null
  /** Fired when the persistable thread changes. `immediate` = a committed change (finish/new
   *  thread) that should be saved now; `false` = draft typing that can be debounced. */
  onThreadChange: ((immediate: boolean) => void) | null = null

  private readonly root: ShadowRoot
  private readonly answerEl: HTMLDivElement
  private readonly redactionEl: HTMLDivElement
  private readonly answerActionsEl: HTMLDivElement
  private readonly flashEl: HTMLSpanElement
  private readonly selEl: HTMLDivElement
  private readonly selLabelEl: HTMLSpanElement
  private readonly selCodeEl: HTMLPreElement
  private readonly noSelEl: HTMLDivElement
  private readonly inputEl: HTMLTextAreaElement
  private readonly askBtn: HTMLButtonElement
  private readonly startBtn: HTMLButtonElement
  private readonly newThreadBtn: HTMLButtonElement
  private flashTimer: number | undefined
  private streaming = false
  private rawAnswer = ''
  /** Finalized conversation turns (oldest first). */
  private turns: DisplayTurn[] = []
  private pendingQuestion: string | null = null
  private pendingDisplay = ''
  private pendingRef: string | undefined
  /** Cached HTML of finalized turns + the in-flight question, so streaming only re-renders the answer. */
  private threadPrefix = ''
  /** User-chosen size; null = default (default width, full height down to the viewport bottom). */
  private size: { w: number | null; h: number | null } = { w: null, h: null }
  private topOffset = 0
  private layoutFrame = 0
  private readonly onLayoutEvent = (): void => this.scheduleLayout()

  constructor() {
    this.host = document.createElement('div')
    this.host.setAttribute('data-ycra-dock', '')
    this.host.setAttribute('collapsed', '') // start as the launcher button; expand on click
    this.root = this.host.attachShadow({ mode: 'open' })
    this.root.innerHTML = TEMPLATE

    const q = <T extends Element>(sel: string): T => this.root.querySelector(sel) as T
    this.answerEl = q('.answer')
    this.answerActionsEl = q('.answer-actions')
    this.flashEl = q('.answer-actions .flash')
    this.redactionEl = q('.redaction-notice')
    this.selEl = q('.sel')
    this.selLabelEl = q('.sel-label')
    this.selCodeEl = q('.sel-code')
    this.noSelEl = q('.no-sel')
    this.inputEl = q('.composer textarea')
    this.askBtn = q('.btn.ask')
    this.startBtn = q('.btn.start')
    this.newThreadBtn = q('.newthread')

    q('.toggle').addEventListener('click', () => this.toggleCollapsed())
    q('.launcher').addEventListener('click', () => this.toggleCollapsed())
    q('.help').addEventListener('click', () => this.onHelp?.())
    q('.sel-clear').addEventListener('click', () => {
      this.setSelection(null)
      this.onClearSelection?.()
    })
    this.newThreadBtn.addEventListener('click', () => this.newThread())
    this.askBtn.addEventListener('click', () => this.submit())
    this.startBtn.addEventListener('click', () => {
      if (!this.streaming) this.onWhereToStart?.()
    })
    q('.copy-answer').addEventListener('click', () => this.copyAnswer())
    this.inputEl.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing) return
      if (e.shiftKey && !(e.metaKey || e.ctrlKey)) return // Shift+Enter = newline
      e.preventDefault()
      this.submit()
    })
    // Draft autosave — debounced by the persistence handler.
    this.inputEl.addEventListener('input', () => this.onThreadChange?.(false))

    this.wireResize()

    // Keep keystrokes inside the dock — GitHub's global hotkeys (s, /, t, f, …) fire
    // on document keydown because focus is in our shadow root (activeElement is the
    // host <div>, not the textarea), and would steal focus to GitHub's search/filter.
    const stop = (e: Event): void => e.stopPropagation()
    this.host.addEventListener('keydown', stop)
    this.host.addEventListener('keyup', stop)
    this.host.addEventListener('keypress', stop)
  }

  mount(parent: ParentNode = document.body): void {
    parent.appendChild(this.host)
    window.addEventListener('scroll', this.onLayoutEvent, { passive: true })
    window.addEventListener('resize', this.onLayoutEvent)
    void this.loadSize()
    this.layout()
  }

  /** Remove the dock and its page-level listeners. */
  unmount(): void {
    window.removeEventListener('scroll', this.onLayoutEvent)
    window.removeEventListener('resize', this.onLayoutEvent)
    cancelAnimationFrame(this.layoutFrame)
    this.pushPage(null)
    this.host.remove()
  }

  isCollapsed(): boolean {
    return this.host.hasAttribute('collapsed')
  }

  private expand(): void {
    if (!this.isCollapsed()) return
    this.host.removeAttribute('collapsed')
    this.layout()
  }

  /** Toggle between the sidebar and the collapsed launcher button. */
  private toggleCollapsed(): void {
    this.host.toggleAttribute('collapsed')
    this.layout()
    if (!this.isCollapsed()) this.inputEl.focus()
  }

  // ── layout / resize ────────────────────────────────────────────────
  private scheduleLayout(): void {
    if (this.layoutFrame) return
    this.layoutFrame = requestAnimationFrame(() => {
      this.layoutFrame = 0
      this.layout()
    })
  }

  /** Shift GitHub's page left so the open sidebar sits beside the diff instead of over it.
   *  `null` releases the space (collapsed, narrow screen, unmounted). */
  private pushPage(width: number | null): void {
    document.documentElement.style.marginRight = width == null ? '' : `${width}px`
  }

  /** Re-measure GitHub's sticky header and apply the sidebar's top offset + size. */
  layout(): void {
    if (this.isCollapsed() || window.innerWidth <= NARROW_PX) {
      this.pushPage(null)
      return
    }
    this.topOffset = measureTopOffset(this.host)
    this.applySize()
  }

  private maxHeight(): number {
    return Math.max(MIN_HEIGHT, window.innerHeight - this.topOffset - BOTTOM_GAP)
  }

  private applySize(): void {
    const s = this.host.style
    s.setProperty('--top', `${this.topOffset}px`)
    const w =
      this.size.w != null
        ? Math.min(Math.max(this.size.w, MIN_WIDTH), Math.max(MIN_WIDTH, window.innerWidth - 120))
        : DEFAULT_WIDTH
    if (this.size.w != null) s.setProperty('--w', `${w}px`)
    else s.removeProperty('--w')
    this.pushPage(w)
    if (this.size.h != null) s.setProperty('--h', `${Math.min(Math.max(this.size.h, MIN_HEIGHT), this.maxHeight())}px`)
    else s.removeProperty('--h')
  }

  private async loadSize(): Promise<void> {
    try {
      const got = await chrome.storage.local.get(SIZE_KEY)
      const saved = got[SIZE_KEY] as { w?: number | null; h?: number | null } | undefined
      if (saved) {
        this.size = {
          w: typeof saved.w === 'number' ? saved.w : null,
          h: typeof saved.h === 'number' ? saved.h : null,
        }
        if (!this.isCollapsed()) this.applySize()
      }
    } catch {
      // Storage unavailable — keep the default size.
    }
  }

  private saveSize(): void {
    try {
      void chrome.storage.local.set({ [SIZE_KEY]: this.size }).catch(() => {})
    } catch {
      // Extension context gone (reloaded) — nothing to persist to.
    }
  }

  /** Drag the left edge (width), bottom edge (height) or bottom-left corner (both).
   *  Double-click a handle to reset that dimension to the default. */
  private wireResize(): void {
    const handles: [string, boolean, boolean][] = [
      ['.rz-w', true, false],
      ['.rz-h', false, true],
      ['.rz-wh', true, true],
    ]
    for (const [sel, doW, doH] of handles) {
      const el = this.root.querySelector(sel) as HTMLElement
      el.addEventListener('pointerdown', (e) => {
        e.preventDefault()
        const rect = this.host.getBoundingClientRect()
        const startX = e.clientX
        const startY = e.clientY
        el.classList.add('active')
        el.setPointerCapture?.(e.pointerId)
        const move = (ev: PointerEvent): void => {
          if (doW) this.size.w = Math.round(rect.width + (startX - ev.clientX))
          if (doH) this.size.h = Math.round(rect.height + (ev.clientY - startY))
          this.applySize()
        }
        const up = (): void => {
          el.classList.remove('active')
          el.removeEventListener('pointermove', move)
          el.removeEventListener('pointerup', up)
          el.removeEventListener('pointercancel', up)
          this.saveSize()
        }
        el.addEventListener('pointermove', move)
        el.addEventListener('pointerup', up)
        el.addEventListener('pointercancel', up)
      })
      el.addEventListener('dblclick', () => {
        if (doW) this.size.w = null
        if (doH) this.size.h = null
        this.applySize()
        this.saveSize()
      })
    }
  }

  // ── selection ──────────────────────────────────────────────────────
  /** Show the code the next question will be about, or the "whole PR" note when none. */
  setSelection(sel: SelectionView | null): void {
    if (!sel) {
      this.selEl.hidden = true
      this.noSelEl.hidden = false
      this.inputEl.placeholder = 'Ask about this PR…'
      return
    }
    this.selLabelEl.textContent = sel.label
    this.selLabelEl.title = sel.label
    this.selCodeEl.textContent = sel.code
    this.selEl.hidden = false
    this.noSelEl.hidden = true
    this.inputEl.placeholder = 'Ask about the selected code…'
  }

  private submit(): void {
    const question = this.inputEl.value.trim()
    if (!question || this.streaming) return
    this.onSubmit?.(question)
  }

  /** Tell the reviewer that secrets were masked before the request left the browser. Shown for
   *  the current turn; cleared when the next ask starts. */
  showRedactionNotice(count: number): void {
    if (count <= 0) return
    this.redactionEl.hidden = false
    this.redactionEl.innerHTML =
      `${icon('shield', 14)}<span>Masked <b>${count}</b> likely secret${count === 1 ? '' : 's'} ` +
      `before sending to the model.</span>`
  }

  private flash(message: string, ok = true): void {
    this.flashEl.innerHTML = `${icon(ok ? 'check' : 'alert', 12)}<span></span>`
    this.flashEl.querySelector('span')!.textContent = message
    this.flashEl.style.color = ok ? 'var(--success)' : 'var(--danger)'
    window.clearTimeout(this.flashTimer)
    this.flashTimer = window.setTimeout(() => this.flashEl.replaceChildren(), 2000)
  }

  private showAnswerActions(visible: boolean): void {
    this.answerActionsEl.hidden = !visible
  }

  private setActionsDisabled(disabled: boolean): void {
    this.askBtn.disabled = disabled
    this.startBtn.disabled = disabled
  }

  private copyAnswer(): void {
    const text = this.rawAnswer.trim()
    if (!text) return
    void navigator.clipboard?.writeText(text).then(
      () => this.flash('Copied'),
      () => this.flash('Copy failed', false),
    )
  }

  // ── conversation ───────────────────────────────────────────────────
  /** The finalized conversation, for the next request's `history`. */
  getHistory(): ChatMessage[] {
    return this.turns.map((t) => ({ role: t.role, content: t.content }))
  }

  /** The persistable state — finalized turns + the current composer draft. */
  getThread(): ThreadState {
    return {
      turns: this.turns.map((t) => ({ ...t })),
      draft: this.inputEl.value,
      review: [],
    }
  }

  /** Restore a saved thread (turns + draft) on mount. Does not fire onThreadChange (it's a
   *  load) and does not expand the dock. */
  restoreThread(state: ThreadState): void {
    this.turns = state.turns.map((t) => ({ ...t }))
    this.inputEl.value = state.draft ?? ''
    if (this.turns.length === 0) return
    this.newThreadBtn.hidden = false
    this.answerEl.className = 'answer'
    this.answerEl.innerHTML = this.finalizedHtml()
    const lastAnswer = [...this.turns].reverse().find((t) => t.role === 'assistant')
    if (lastAnswer) {
      this.rawAnswer = lastAnswer.content // so Copy acts on the restored answer
      this.showAnswerActions(true)
    }
  }

  /** Clear the thread back to the empty placeholder. */
  newThread(): void {
    this.turns = []
    this.redactionEl.hidden = true
    this.pendingQuestion = null
    this.pendingDisplay = ''
    this.pendingRef = undefined
    this.threadPrefix = ''
    this.rawAnswer = ''
    this.showAnswerActions(false)
    this.newThreadBtn.hidden = true
    this.answerEl.className = 'answer placeholder'
    this.answerEl.textContent = EMPTY_TEXT
    this.onThreadChange?.(true)
  }

  private questionHtml(display: string, ref?: string): string {
    const refHtml = ref ? `<span class="turn-ref">about ${escapeHtml(ref)}</span>` : ''
    return `<div class="turn-q">${escapeHtml(display)}${refHtml}</div>`
  }

  /** Rendered HTML for the finalized turns — questions verbatim, answers as markdown. */
  private finalizedHtml(): string {
    return this.turns
      .map((t) =>
        t.role === 'user'
          ? this.questionHtml(t.display ?? t.content, t.ref)
          : `<div class="turn-a">${DOMPurify.sanitize(marked.parse(t.content) as string)}</div>`,
      )
      .join('')
  }

  // ── ask lifecycle ──────────────────────────────────────────────────
  /** Begin a turn. `display` overrides the shown question; `ref` names what it's about. */
  startAnswer(question: string, display?: string, ref?: string): void {
    this.streaming = true
    this.setActionsDisabled(true)
    this.redactionEl.hidden = true // cleared per turn; META re-shows it if needed
    this.expand()
    this.rawAnswer = ''
    this.pendingQuestion = question
    this.pendingDisplay = display ?? question
    this.pendingRef = ref
    this.showAnswerActions(false)
    // The question is now in the thread — clear the composer.
    if (this.inputEl.value.trim() === question.trim()) this.inputEl.value = ''
    this.threadPrefix = this.finalizedHtml() + this.questionHtml(this.pendingDisplay, ref)
    this.answerEl.className = 'answer'
    this.answerEl.innerHTML =
      this.threadPrefix +
      `<div class="status-row spinner">${icon('spinner', 15)}<span>Thinking…</span></div>`
    this.answerEl.scrollTop = this.answerEl.scrollHeight
  }

  appendText(delta: string): void {
    this.rawAnswer += delta
    this.answerEl.innerHTML =
      this.threadPrefix +
      `<div class="turn-a">${DOMPurify.sanitize(marked.parse(this.rawAnswer) as string)}</div>`
    this.answerEl.scrollTop = this.answerEl.scrollHeight
  }

  finishAnswer(): void {
    this.streaming = false
    this.setActionsDisabled(false)
    if (this.rawAnswer.trim() && this.pendingQuestion != null) {
      const user: DisplayTurn = { role: 'user', content: this.pendingQuestion, display: this.pendingDisplay }
      if (this.pendingRef) user.ref = this.pendingRef
      this.turns.push(user, { role: 'assistant', content: this.rawAnswer })
      this.pendingQuestion = null
      this.newThreadBtn.hidden = false
      this.answerEl.className = 'answer'
      this.answerEl.innerHTML = this.finalizedHtml()
      this.answerEl.scrollTop = this.answerEl.scrollHeight
      this.showAnswerActions(true)
      this.onThreadChange?.(true) // persist the committed turn
    } else {
      this.pendingQuestion = null
      this.answerEl.innerHTML =
        this.threadPrefix + `<div class="status-row"><span>(no response)</span></div>`
    }
  }

  showError(message: string): void {
    this.streaming = false
    this.setActionsDisabled(false)
    this.expand()
    this.showAnswerActions(false)
    this.pendingQuestion = null
    this.answerEl.className = 'answer'
    this.answerEl.innerHTML =
      this.finalizedHtml() +
      `<div class="status-row error">${icon('alert', 16)}<span class="msg"></span></div>`
    this.answerEl.querySelector('.status-row.error .msg')!.textContent = message
    this.answerEl.scrollTop = this.answerEl.scrollHeight
  }
}

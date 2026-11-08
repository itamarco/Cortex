// Best-effort integration tests for the content-script entry point (src/content/index.ts).
//
// The module is a singleton driven entirely by side effects: importing it mounts the real
// DockPanel on a PR page and wires its callbacks to ask()/guard logic. We drive it the
// way the user does — through the dock's real shadow-DOM controls — and assert on observable
// behaviour: the streamed answer text, error rows, GitHub message payloads, and the guard
// messages shown when there's no PR or no selection.
//
// Network/SDK never runs: chrome.runtime.connect returns a fake port we drive by hand, and
// chrome.runtime.sendMessage is a vi.fn().

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PORT_NAME } from '../shared/messages'
import { DOCK_SELECTOR } from './dock/dock-panel'
import type { BackgroundToContent } from '../shared/messages'

// ── fake long-lived port (chrome.runtime.connect) ─────────────────────────────
interface FakePort {
  name: string
  postMessage: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
  /** Push a background→content message to every registered onMessage listener. */
  emit: (msg: BackgroundToContent) => void
  /** Fire the onDisconnect listeners (simulates a lost connection). */
  drop: () => void
  disconnected: boolean
}

function makeFakePort(name: string): FakePort {
  const msgListeners = new Set<(m: BackgroundToContent) => void>()
  const discListeners = new Set<() => void>()
  const port: FakePort = {
    name,
    disconnected: false,
    postMessage: vi.fn(),
    disconnect: vi.fn(() => {
      port.disconnected = true
    }),
    emit: (msg) => msgListeners.forEach((l) => l(msg)),
    drop: () => discListeners.forEach((l) => l()),
  }
  // The shape the content script actually consumes.
  Object.assign(port, {
    onMessage: { addListener: (l: (m: BackgroundToContent) => void) => msgListeners.add(l) },
    onDisconnect: { addListener: (l: () => void) => discListeners.add(l) },
  })
  return port
}

/** All ports handed out by chrome.runtime.connect during a test. */
let ports: FakePort[] = []

function lastPort(): FakePort {
  expect(ports.length).toBeGreaterThan(0)
  return ports[ports.length - 1]
}

// ── DOM access into the mounted dock's shadow root ────────────────────────────
function dockRoot(): ShadowRoot {
  const host = document.querySelector(DOCK_SELECTOR) as HTMLElement | null
  expect(host).not.toBeNull()
  const root = host!.shadowRoot
  expect(root).not.toBeNull()
  return root!
}

function q<T extends Element>(sel: string): T {
  const el = dockRoot().querySelector(sel) as T | null
  expect(el, `selector ${sel}`).not.toBeNull()
  return el!
}

function answerText(): string {
  return q('.answer').textContent ?? ''
}

function answerHtml(): string {
  return (q('.answer') as HTMLElement).innerHTML
}

/** Type into the composer and click "Ask" — drives onSubmit → ask(). */
function ask(question: string): void {
  const input = q<HTMLTextAreaElement>('.composer textarea')
  input.value = question
  q<HTMLButtonElement>('.btn.ask').click()
}

// ── URL + module bootstrap ────────────────────────────────────────────────────
const PR_URL = 'https://github.com/octo/repo/pull/42'
const NON_PR_URL = 'https://github.com/octo/repo'

function setUrl(href: string): void {
  // jsdom keeps location and history in sync; replaceState updates location.pathname.
  const path = new URL(href).pathname
  window.history.replaceState({}, '', path)
}

/** Re-import the entry module fresh so its top-level syncToPr() mounts a new dock for the
 *  current URL. Returns nothing — the dock lives in document.body. */
async function bootContentScript(): Promise<void> {
  vi.resetModules()
  await import('./index')
}

beforeEach(() => {
  ports = []
  document.body.innerHTML = ''
  document.documentElement.removeAttribute('data-ycra-loaded')
  delete (document.documentElement.dataset as Record<string, string>).ycraLoaded

  // chrome.runtime.connect → a fresh fake port, recorded for assertions.
  ;(globalThis as any).chrome.runtime.connect = vi.fn((info: { name: string }) => {
    const p = makeFakePort(info.name)
    ports.push(p)
    return p as unknown
  })
  // Default sendMessage: resolve to a benign ok result; individual tests override.
  ;(globalThis as any).chrome.runtime.sendMessage = vi.fn(() => Promise.resolve({ ok: true }))
})

afterEach(() => {
  vi.useRealTimers()
})

describe('ASK streaming over the port', () => {
  it('opens a port named PORT_NAME and posts an ASK with the typed question + PR context', async () => {
    setUrl(PR_URL)
    await bootContentScript()

    // Without a selection, onSubmit short-circuits with a guard — give it a selection first.
    // We simulate the remembered diff selection via a selectionchange the module listens to.
    seedSelection({ file: 'src/a.ts', lineRange: [10, 12], selectedCode: 'const x = 1', anchor: { line: 12, side: 'RIGHT' } })

    ask('Why is this here?')

    const port = lastPort()
    expect(port.name).toBe(PORT_NAME)
    expect(port.postMessage).toHaveBeenCalledTimes(1)
    const sent = port.postMessage.mock.calls[0][0]
    expect(sent.type).toBe('ASK')
    expect(typeof sent.id).toBe('string')
    expect(sent.request.question).toBe('Why is this here?')
    expect(sent.request.context).toMatchObject({
      repo: 'octo/repo',
      prNumber: 42,
      file: 'src/a.ts',
      lineRange: [10, 12],
    })
    // selectedCode is the captured selection text (spans the selected rows).
    expect(sent.request.context.selectedCode).toContain('const x = 1')
    expect(sent.request.context.language).toBe('typescript')
  })

  it('CHUNK appends streamed text into the answer; multiple chunks accumulate', async () => {
    setUrl(PR_URL)
    await bootContentScript()
    seedSelection({ file: 'src/a.ts', lineRange: [1, 1], selectedCode: 'x', anchor: { line: 1, side: 'RIGHT' } })
    ask('Explain')

    const port = lastPort()
    const id = port.postMessage.mock.calls[0][0].id

    port.emit({ type: 'CHUNK', id, delta: 'Hello ' })
    port.emit({ type: 'CHUNK', id, delta: 'world' })

    expect(answerText()).toContain('Hello world')
  })

  it('DONE finishes the answer (commits the turn, port disconnected, actions revealed)', async () => {
    setUrl(PR_URL)
    await bootContentScript()
    seedSelection({ file: 'src/a.ts', lineRange: [1, 1], selectedCode: 'x', anchor: { line: 1, side: 'RIGHT' } })
    ask('Explain')

    const port = lastPort()
    const id = port.postMessage.mock.calls[0][0].id
    port.emit({ type: 'CHUNK', id, delta: 'Final answer.' })
    port.emit({ type: 'DONE', id })

    expect(port.disconnect).toHaveBeenCalledTimes(1)
    // The committed answer is still shown, and the Copy action appears.
    expect(answerText()).toContain('Final answer.')
    expect((q('.answer-actions') as HTMLElement).hidden).toBe(false)
    // The question is committed as a finalized turn (the "You" question div).
    expect(q('.turn-q').textContent).toContain('Explain')
  })

  it('ERROR renders the error row and disconnects the port', async () => {
    setUrl(PR_URL)
    await bootContentScript()
    seedSelection({ file: 'src/a.ts', lineRange: [1, 1], selectedCode: 'x', anchor: { line: 1, side: 'RIGHT' } })
    ask('Explain')

    const port = lastPort()
    const id = port.postMessage.mock.calls[0][0].id
    port.emit({ type: 'ERROR', id, message: 'rate limited' })

    expect(port.disconnect).toHaveBeenCalledTimes(1)
    expect(q('.status-row.error .msg').textContent).toBe('rate limited')
  })

  it('META shows the redaction notice before the first chunk', async () => {
    setUrl(PR_URL)
    await bootContentScript()
    seedSelection({ file: 'src/a.ts', lineRange: [1, 1], selectedCode: 'x', anchor: { line: 1, side: 'RIGHT' } })
    ask('Explain')

    const port = lastPort()
    const id = port.postMessage.mock.calls[0][0].id
    port.emit({ type: 'META', id, redactedSecrets: 2 })

    const notice = q<HTMLElement>('.redaction-notice')
    expect(notice.hidden).toBe(false)
    expect(notice.textContent).toContain('2')
  })

  it('ignores messages whose id does not match the in-flight ask', async () => {
    setUrl(PR_URL)
    await bootContentScript()
    seedSelection({ file: 'src/a.ts', lineRange: [1, 1], selectedCode: 'x', anchor: { line: 1, side: 'RIGHT' } })
    ask('Explain')

    const port = lastPort()
    port.emit({ type: 'CHUNK', id: 'some-other-id', delta: 'leak' })

    expect(answerText()).not.toContain('leak')
    // Still in the "Thinking…" state since nothing for our id arrived.
    expect(answerText()).toContain('Thinking')
  })

  it('a second ask opens a fresh port and threads history from the committed turn', async () => {
    setUrl(PR_URL)
    await bootContentScript()
    seedSelection({ file: 'src/a.ts', lineRange: [1, 1], selectedCode: 'x', anchor: { line: 1, side: 'RIGHT' } })

    ask('First question')
    const p1 = lastPort()
    const id1 = p1.postMessage.mock.calls[0][0].id
    p1.emit({ type: 'CHUNK', id: id1, delta: 'First answer.' })
    p1.emit({ type: 'DONE', id: id1 })

    // The selection is consumed by the DOM range; re-seed and ask again.
    seedSelection({ file: 'src/a.ts', lineRange: [2, 2], selectedCode: 'z', anchor: { line: 2, side: 'RIGHT' } })
    ask('Follow up')

    expect(ports).toHaveLength(2)
    const sent2 = lastPort().postMessage.mock.calls[0][0]
    expect(sent2.id).not.toBe(id1) // a fresh correlation id per ask
    // The first exchange is threaded as history (user + assistant turns, oldest first).
    expect(sent2.request.history).toEqual([
      { role: 'user', content: 'First question' },
      { role: 'assistant', content: 'First answer.' },
    ])
  })
})

describe('lost connection', () => {
  it('onDisconnect before a DONE/ERROR shows a "connection lost" error', async () => {
    setUrl(PR_URL)
    await bootContentScript()
    seedSelection({ file: 'src/a.ts', lineRange: [1, 1], selectedCode: 'x', anchor: { line: 1, side: 'RIGHT' } })
    ask('Explain')

    lastPort().drop()

    expect(q('.status-row.error .msg').textContent).toMatch(/connection.*lost/i)
  })

  it('onDisconnect AFTER a DONE does NOT overwrite the answer with an error', async () => {
    setUrl(PR_URL)
    await bootContentScript()
    seedSelection({ file: 'src/a.ts', lineRange: [1, 1], selectedCode: 'x', anchor: { line: 1, side: 'RIGHT' } })
    ask('Explain')

    const port = lastPort()
    const id = port.postMessage.mock.calls[0][0].id
    port.emit({ type: 'CHUNK', id, delta: 'all good' })
    port.emit({ type: 'DONE', id })
    port.drop() // settled — should be a no-op

    expect(dockRoot().querySelector('.status-row.error')).toBeNull()
    expect(answerText()).toContain('all good')
  })

  it('onDisconnect AFTER an ERROR does NOT replace the original error message', async () => {
    setUrl(PR_URL)
    await bootContentScript()
    seedSelection({ file: 'src/a.ts', lineRange: [1, 1], selectedCode: 'x', anchor: { line: 1, side: 'RIGHT' } })
    ask('Explain')

    const port = lastPort()
    const id = port.postMessage.mock.calls[0][0].id
    port.emit({ type: 'ERROR', id, message: 'boom' })
    port.drop() // settled — must not swap the message to "connection lost"

    expect(q('.status-row.error .msg').textContent).toBe('boom')
  })
})

describe('guards: no PR page', () => {
  it('Ask on a non-PR page shows the "open a pull request" guard and opens no port', async () => {
    setUrl(NON_PR_URL)
    await bootContentScript()
    // On a non-PR page the dock is NOT mounted (syncToPr removes it), so there is no UI to
    // drive. Assert the dock is absent — the guard for ask is unreachable because the surface
    // is gone. This documents the real mount behaviour.
    expect(document.querySelector(DOCK_SELECTOR)).toBeNull()
    expect((globalThis as any).chrome.runtime.connect).not.toHaveBeenCalled()
  })

  it('navigating PR → non-PR tears down the dock; back to a PR remounts it', async () => {
    setUrl(PR_URL)
    await bootContentScript()
    expect(document.querySelector(DOCK_SELECTOR)).not.toBeNull()

    setUrl(NON_PR_URL)
    window.dispatchEvent(new Event('popstate'))
    expect(document.querySelector(DOCK_SELECTOR)).toBeNull()

    setUrl(PR_URL)
    window.dispatchEvent(new Event('popstate'))
    expect(document.querySelector(DOCK_SELECTOR)).not.toBeNull()
  })
})

describe('no selection → the question is about the whole PR', () => {
  it('Ask with no selection sends mode=summary with PR context only', async () => {
    setUrl(PR_URL)
    await bootContentScript()
    ask('What does this PR change?')

    const sent = lastPort().postMessage.mock.calls[0][0]
    expect(sent.request.question).toBe('What does this PR change?')
    expect(sent.request.mode).toBe('summary')
    expect(sent.request.context).toMatchObject({ repo: 'octo/repo', prNumber: 42 })
    expect(sent.request.context.file).toBeUndefined()
    expect(sent.request.context.selectedCode).toBeUndefined()
  })

  it('the thread labels a whole-PR question "about whole PR"', async () => {
    setUrl(PR_URL)
    await bootContentScript()
    ask('Overall risk?')
    expect(q('.turn-q .turn-ref').textContent).toBe('about whole PR')
  })

  it('a selection-scoped ask is not mode=summary and is labelled with the selection', async () => {
    setUrl(PR_URL)
    await bootContentScript()
    seedSelection({ file: 'src/a.ts', lineRange: [3, 4], selectedCode: 'y', anchor: { line: 4, side: 'RIGHT' } })
    ask('Why?')

    const sent = lastPort().postMessage.mock.calls[0][0]
    expect(sent.request.mode).toBeUndefined()
    expect(q('.turn-q .turn-ref').textContent).toBe('about src/a.ts :3-4')
  })

  it('clearing the selection (✕) switches the next ask back to the whole PR', async () => {
    setUrl(PR_URL)
    await bootContentScript()
    seedSelection({ file: 'src/a.ts', lineRange: [1, 1], selectedCode: 'x', anchor: { line: 1, side: 'RIGHT' } })
    q<HTMLButtonElement>('.sel-clear').click()
    ask('And now?')

    const sent = lastPort().postMessage.mock.calls[0][0]
    expect(sent.request.mode).toBe('summary')
    expect(sent.request.context.selectedCode).toBeUndefined()
  })
})

describe('"Where to start?" quick action', () => {
  it('sends the reading-order instruction as a whole-PR ask and shows a short label', async () => {
    setUrl(PR_URL)
    await bootContentScript()
    q<HTMLButtonElement>('.btn.start').click()

    const sent = lastPort().postMessage.mock.calls[0][0]
    expect(sent.request.mode).toBe('summary')
    expect(sent.request.question).toContain('**Reading order**')
    expect(sent.request.context.file).toBeUndefined()
    expect(q('.turn-q').textContent).toContain('Where to start?')
    expect(q('.turn-q').textContent).not.toContain('Reading order')
  })

  it('ignores clicks while an answer is streaming', async () => {
    setUrl(PR_URL)
    await bootContentScript()
    q<HTMLButtonElement>('.btn.start').click()
    q<HTMLButtonElement>('.btn.start').click()
    expect(ports).toHaveLength(1)
  })
})

describe('help', () => {
  it('Help sends an OPEN_HELP message to the background', async () => {
    setUrl(PR_URL)
    await bootContentScript()
    ;(globalThis as any).chrome.runtime.sendMessage = vi.fn(() => Promise.resolve(undefined))
    ;(dockRoot().querySelector('.help') as HTMLButtonElement).click()

    expect((globalThis as any).chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: 'OPEN_HELP' })
  })
})

describe('selection block', () => {
  it('a captured diff selection shows the file/lines and the code in the sidebar', async () => {
    setUrl(PR_URL)
    await bootContentScript()
    expect(q<HTMLElement>('.sel').hidden).toBe(true)
    expect(q<HTMLElement>('.no-sel').hidden).toBe(false)

    seedSelection({
      file: 'src/feature.ts',
      lineRange: [8, 12],
      selectedCode: 'block',
      anchor: { line: 12, side: 'RIGHT' },
    })

    expect(q<HTMLElement>('.sel').hidden).toBe(false)
    expect(q<HTMLElement>('.no-sel').hidden).toBe(true)
    expect(q('.sel-label').textContent).toBe('src/feature.ts :8-12')
    expect(q('.sel-code').textContent).toContain('block')
  })
})

describe('redaction notice lifecycle', () => {
  it('META shows the notice, and the NEXT ask clears it (per-turn, not sticky)', async () => {
    setUrl(PR_URL)
    await bootContentScript()
    seedSelection({ file: 'src/a.ts', lineRange: [1, 1], selectedCode: 'x', anchor: { line: 1, side: 'RIGHT' } })
    ask('First')

    const p1 = lastPort()
    const id1 = p1.postMessage.mock.calls[0][0].id
    p1.emit({ type: 'META', id: id1, redactedSecrets: 3 })
    expect(q<HTMLElement>('.redaction-notice').hidden).toBe(false)
    p1.emit({ type: 'CHUNK', id: id1, delta: 'a' })
    p1.emit({ type: 'DONE', id: id1 })

    // A second ask with no META must not carry the previous turn's notice.
    seedSelection({ file: 'src/a.ts', lineRange: [2, 2], selectedCode: 'y', anchor: { line: 2, side: 'RIGHT' } })
    ask('Second')
    expect(q<HTMLElement>('.redaction-notice').hidden).toBe(true)
  })

  it('META with redactedSecrets=0 shows no notice', async () => {
    setUrl(PR_URL)
    await bootContentScript()
    seedSelection({ file: 'src/a.ts', lineRange: [1, 1], selectedCode: 'x', anchor: { line: 1, side: 'RIGHT' } })
    ask('Explain')

    const port = lastPort()
    const id = port.postMessage.mock.calls[0][0].id
    port.emit({ type: 'META', id, redactedSecrets: 0 })

    expect(q<HTMLElement>('.redaction-notice').hidden).toBe(true)
  })
})

// ── helpers that depend on the real selection capture path ─────────────────────

/** Microtask flush so awaited sendMessage promises settle before assertions. */
async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

/**
 * Make the content script's document-wide `selectionchange` handler capture a known selection.
 * captureSelection() reads window.getSelection() + walks the DOM, so we build a minimal diff
 * row that matches its selectors, select its text, and fire selectionchange.
 *
 * The module remembers this as `lastSelection`, which Ask/Suggest/Post read.
 */
function seedSelection(opts: {
  file: string
  lineRange: [number, number]
  selectedCode: string
  anchor: { line: number; side: 'LEFT' | 'RIGHT' }
}): void {
  // Build a GitHub "/changes"-style diff grid the selection module understands:
  //  - aria-label="Diff for: <path>"  → file path
  //  - data-line-number + data-diff-side on cells → line/side
  const grid = document.createElement('div')
  grid.setAttribute('aria-label', `Diff for: ${opts.file}`)

  const makeRow = (line: number): HTMLElement => {
    const row = document.createElement('div')
    row.setAttribute('role', 'row')
    const gutter = document.createElement('span')
    gutter.setAttribute('data-line-number', String(line))
    gutter.setAttribute('data-diff-side', opts.anchor.side.toLowerCase())
    const code = document.createElement('span')
    code.className = 'code'
    code.textContent = opts.selectedCode
    row.append(gutter, code)
    return row
  }

  const startRow = makeRow(opts.lineRange[0])
  const endRow = makeRow(opts.lineRange[1])
  grid.append(startRow, endRow)
  document.body.appendChild(grid)

  const startText = startRow.querySelector('.code')!.firstChild!
  const endText = endRow.querySelector('.code')!.firstChild!

  const range = document.createRange()
  range.setStart(startText, 0)
  range.setEnd(endText, (endText.textContent ?? '').length)
  const sel = window.getSelection()!
  sel.removeAllRanges()
  sel.addRange(range)

  document.dispatchEvent(new Event('selectionchange'))
}

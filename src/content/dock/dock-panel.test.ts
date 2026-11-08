// Regression suite for the Cortex chat sidebar (src/content/dock/dock-panel.ts).
//
// DockPanel mounts a plain <div> host with an OPEN shadow root (content scripts can't use
// custom elements). Every test instantiates a fresh DockPanel and asserts on that shadow DOM.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { DockPanel, DOCK_SELECTOR, SIZE_KEY, measureTopOffset } from './dock-panel'
import type { ThreadState } from '../../shared/persistence'
import { chromeStore } from '../../../test/setup'

/** Build a fresh panel mounted into document.body, with every on* callback wired to a vi.fn(). */
function makePanel() {
  const panel = new DockPanel()
  const cb = {
    onSubmit: vi.fn(),
    onWhereToStart: vi.fn(),
    onClearSelection: vi.fn(),
    onHelp: vi.fn(),
    onThreadChange: vi.fn(),
  }
  Object.assign(panel, cb)
  panel.mount()
  const root = panel.host.shadowRoot as ShadowRoot
  return { panel, cb, root }
}

function composer(root: ShadowRoot): HTMLTextAreaElement {
  return root.querySelector('.composer textarea') as HTMLTextAreaElement
}

function q<T extends Element = HTMLElement>(root: ShadowRoot, sel: string): T {
  return root.querySelector(sel) as T
}

function typeInto(ta: HTMLTextAreaElement, text: string): void {
  ta.value = text
  ta.dispatchEvent(new Event('input', { bubbles: true }))
}

function key(ta: HTMLTextAreaElement, init: KeyboardEventInit): KeyboardEvent {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  ta.dispatchEvent(e)
  return e
}

/** Let pending promise callbacks (storage reads, clipboard) settle. */
async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) await Promise.resolve()
}

const WIDE = 1400
const TALL = 900

beforeEach(() => {
  document.body.innerHTML = ''
  document.documentElement.style.marginRight = ''
  Object.defineProperty(window, 'innerWidth', { value: WIDE, configurable: true, writable: true })
  Object.defineProperty(window, 'innerHeight', { value: TALL, configurable: true, writable: true })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('DockPanel — construction', () => {
  it('creates a host div matchable by DOCK_SELECTOR with an open shadow root', () => {
    const { panel, root } = makePanel()
    expect(document.querySelector(DOCK_SELECTOR)).toBe(panel.host)
    expect(root.querySelector('.panel')).not.toBeNull()
    expect(root.querySelector('.launcher')).not.toBeNull()
    expect(composer(root)).not.toBeNull()
  })

  it('starts collapsed (launcher state) and does not push the page', () => {
    const { panel } = makePanel()
    expect(panel.isCollapsed()).toBe(true)
    expect(document.documentElement.style.marginRight).toBe('')
  })

  it('has only the chat controls — the old review/post/tray UI is gone', () => {
    const { root } = makePanel()
    for (const sel of ['.btn.post', '.btn.addreview', '.btn.suggest', '.btn.summarize', '.btn.review', '.tray', '.review-panel', 'select.lens']) {
      expect(root.querySelector(sel), sel).toBeNull()
    }
    expect(root.querySelector('.btn.ask')).not.toBeNull()
    expect(root.querySelector('.btn.start')!.textContent).toContain('Where to start?')
  })

  it('unmount removes the host and releases the page push', () => {
    const { panel, root } = makePanel()
    q(root, '.launcher').click()
    expect(document.documentElement.style.marginRight).not.toBe('')
    panel.unmount()
    expect(document.querySelector(DOCK_SELECTOR)).toBeNull()
    expect(document.documentElement.style.marginRight).toBe('')
  })
})

describe('DockPanel — open / close', () => {
  it('the launcher opens the sidebar and the header ✕ closes it', () => {
    const { panel, root } = makePanel()
    q(root, '.launcher').click()
    expect(panel.isCollapsed()).toBe(false)
    q(root, '.toggle').click()
    expect(panel.isCollapsed()).toBe(true)
  })

  it('opening pushes the page left by the sidebar width; closing releases it', () => {
    const { root } = makePanel()
    q(root, '.launcher').click()
    expect(document.documentElement.style.marginRight).toBe('420px')
    q(root, '.toggle').click()
    expect(document.documentElement.style.marginRight).toBe('')
  })

  it('on a narrow screen it does not push the page (bottom-bar mode)', () => {
    window.innerWidth = 600
    const { root } = makePanel()
    q(root, '.launcher').click()
    expect(document.documentElement.style.marginRight).toBe('')
  })

  it('help button fires onHelp without collapsing', () => {
    const { panel, cb, root } = makePanel()
    q(root, '.launcher').click()
    q(root, '.help').click()
    expect(cb.onHelp).toHaveBeenCalledTimes(1)
    expect(panel.isCollapsed()).toBe(false)
  })
})

describe('DockPanel — composer', () => {
  it('Ask delivers the exact trimmed composer text to onSubmit', () => {
    const { cb, root } = makePanel()
    typeInto(composer(root), '  why is this here?  ')
    q(root, '.btn.ask').click()
    expect(cb.onSubmit).toHaveBeenCalledWith('why is this here?')
  })

  it('ignores empty / whitespace-only input', () => {
    const { cb, root } = makePanel()
    typeInto(composer(root), '   ')
    q(root, '.btn.ask').click()
    expect(cb.onSubmit).not.toHaveBeenCalled()
  })

  it('Enter submits; Shift+Enter does not (newline)', () => {
    const { cb, root } = makePanel()
    const ta = composer(root)
    typeInto(ta, 'hello')
    const shift = key(ta, { key: 'Enter', shiftKey: true })
    expect(shift.defaultPrevented).toBe(false)
    expect(cb.onSubmit).not.toHaveBeenCalled()
    const plain = key(ta, { key: 'Enter' })
    expect(plain.defaultPrevented).toBe(true)
    expect(cb.onSubmit).toHaveBeenCalledWith('hello')
  })

  it('Cmd/Ctrl+Enter also submits', () => {
    const { cb, root } = makePanel()
    typeInto(composer(root), 'q')
    key(composer(root), { key: 'Enter', metaKey: true })
    expect(cb.onSubmit).toHaveBeenCalledTimes(1)
  })

  it('Enter during IME composition does not submit', () => {
    const { cb, root } = makePanel()
    typeInto(composer(root), 'q')
    key(composer(root), { key: 'Enter', isComposing: true })
    expect(cb.onSubmit).not.toHaveBeenCalled()
  })

  it('keystrokes do not leak to GitHub hotkeys on the document', () => {
    const { root } = makePanel()
    const docKey = vi.fn()
    document.addEventListener('keydown', docKey)
    try {
      key(composer(root), { key: 's', composed: true })
      expect(docKey).not.toHaveBeenCalled()
    } finally {
      document.removeEventListener('keydown', docKey)
    }
  })

  it('typing fires a debounced draft save (onThreadChange(false))', () => {
    const { cb, root } = makePanel()
    typeInto(composer(root), 'draft')
    expect(cb.onThreadChange).toHaveBeenCalledWith(false)
  })
})

describe('DockPanel — "Where to start?"', () => {
  it('fires onWhereToStart when idle', () => {
    const { cb, root } = makePanel()
    q(root, '.btn.start').click()
    expect(cb.onWhereToStart).toHaveBeenCalledTimes(1)
  })

  it('is disabled and ignored while streaming, then re-enabled', () => {
    const { panel, cb, root } = makePanel()
    panel.startAnswer('q')
    expect(q<HTMLButtonElement>(root, '.btn.start').disabled).toBe(true)
    expect(q<HTMLButtonElement>(root, '.btn.ask').disabled).toBe(true)
    q(root, '.btn.start').click()
    expect(cb.onWhereToStart).not.toHaveBeenCalled()
    panel.appendText('a')
    panel.finishAnswer()
    expect(q<HTMLButtonElement>(root, '.btn.start').disabled).toBe(false)
  })

  it('Ask is gated while streaming', () => {
    const { panel, cb, root } = makePanel()
    panel.startAnswer('first')
    typeInto(composer(root), 'second')
    q(root, '.btn.ask').click()
    expect(cb.onSubmit).not.toHaveBeenCalled()
  })
})

describe('DockPanel — selection block', () => {
  it('with no selection, shows the "whole PR" note and a PR placeholder', () => {
    const { root } = makePanel()
    expect(q(root, '.sel').hidden).toBe(true)
    expect(q(root, '.no-sel').hidden).toBe(false)
    expect(q(root, '.no-sel').textContent).toContain('whole PR')
    expect(composer(root).placeholder).toBe('Ask about this PR…')
  })

  it('setSelection shows the label and the selected code', () => {
    const { panel, root } = makePanel()
    panel.setSelection({ label: 'src/a.ts :3-5', code: 'const x = 1\nconst y = 2' })
    expect(q(root, '.sel').hidden).toBe(false)
    expect(q(root, '.no-sel').hidden).toBe(true)
    expect(q(root, '.sel-label').textContent).toBe('src/a.ts :3-5')
    expect(q(root, '.sel-code').textContent).toBe('const x = 1\nconst y = 2')
    expect(composer(root).placeholder).toBe('Ask about the selected code…')
  })

  it('renders the selected code as text (no HTML injection)', () => {
    const { panel, root } = makePanel()
    panel.setSelection({ label: '<b>x</b>', code: '<img src=x onerror=alert(1)>' })
    expect(q(root, '.sel-code').querySelector('img')).toBeNull()
    expect(q(root, '.sel-label').querySelector('b')).toBeNull()
  })

  it('updates when called repeatedly', () => {
    const { panel, root } = makePanel()
    panel.setSelection({ label: 'a.ts :1-1', code: 'a' })
    panel.setSelection({ label: 'b.ts :2-5', code: 'b' })
    expect(q(root, '.sel-label').textContent).toBe('b.ts :2-5')
    expect(q(root, '.sel-code').textContent).toBe('b')
  })

  it('the ✕ clears the block and fires onClearSelection', () => {
    const { panel, cb, root } = makePanel()
    panel.setSelection({ label: 'a.ts :1-1', code: 'a' })
    q(root, '.sel-clear').click()
    expect(cb.onClearSelection).toHaveBeenCalledTimes(1)
    expect(q(root, '.sel').hidden).toBe(true)
    expect(q(root, '.no-sel').hidden).toBe(false)
  })
})

describe('DockPanel — answer lifecycle', () => {
  it('startAnswer shows "Thinking…", expands the dock, and echoes the question', () => {
    const { panel, root } = makePanel()
    panel.startAnswer('What does this do?')
    expect(panel.isCollapsed()).toBe(false)
    expect(q(root, '.answer .status-row.spinner')).not.toBeNull()
    expect(q(root, '.answer .turn-q').textContent).toBe('What does this do?')
  })

  it('startAnswer clears the composer when it holds the asked question', () => {
    const { panel, root } = makePanel()
    typeInto(composer(root), 'Why?')
    panel.startAnswer('Why?')
    expect(composer(root).value).toBe('')
  })

  it('shows the "about …" reference under the question', () => {
    const { panel, root } = makePanel()
    panel.startAnswer('Why?', undefined, 'src/a.ts :3-5')
    expect(q(root, '.turn-q .turn-ref').textContent).toBe('about src/a.ts :3-5')
  })

  it('escapes HTML in the question and the reference', () => {
    const { panel, root } = makePanel()
    panel.startAnswer('<img src=x onerror=alert(1)>', undefined, '<b>ref</b>')
    const turnQ = q(root, '.answer .turn-q')
    expect(turnQ.querySelector('img')).toBeNull()
    expect(turnQ.querySelector('b')).toBeNull()
  })

  it('uses the display label instead of the raw prompt', () => {
    const { panel, root } = makePanel()
    panel.startAnswer('long instruction the model sees', 'Where to start?')
    expect(q(root, '.answer .turn-q').textContent).toBe('Where to start?')
  })

  it('appendText accumulates deltas and renders markdown', () => {
    const { panel, root } = makePanel()
    panel.startAnswer('q')
    panel.appendText('Hello ')
    panel.appendText('**world**')
    expect(q(root, '.answer .turn-a strong').textContent).toBe('world')
  })

  it('sanitizes model markdown (no script injection)', () => {
    const { panel, root } = makePanel()
    panel.startAnswer('q')
    panel.appendText('<img src=x onerror="alert(1)">')
    const img = q(root, '.answer .turn-a img')
    expect(img?.getAttribute('onerror') ?? null).toBeNull()
  })

  it('finishAnswer commits the turn (with its ref), shows Copy, persists', () => {
    const { panel, cb, root } = makePanel()
    panel.startAnswer('My question', undefined, 'whole PR')
    panel.appendText('My answer')
    cb.onThreadChange.mockClear()
    panel.finishAnswer()
    expect(panel.getHistory()).toEqual([
      { role: 'user', content: 'My question' },
      { role: 'assistant', content: 'My answer' },
    ])
    expect(panel.getThread().turns[0].ref).toBe('whole PR')
    expect(q(root, '.answer-actions').hidden).toBe(false)
    expect(q(root, '.newthread').hidden).toBe(false)
    expect(q(root, '.turn-q .turn-ref').textContent).toBe('about whole PR')
    expect(cb.onThreadChange).toHaveBeenCalledWith(true)
  })

  it('finishAnswer with an empty answer shows "(no response)" and commits nothing', () => {
    const { panel, root } = makePanel()
    panel.startAnswer('q')
    panel.finishAnswer()
    expect(q(root, '.answer').textContent).toContain('(no response)')
    expect(panel.getHistory()).toEqual([])
  })

  it('history accumulates oldest first and omits display/ref', () => {
    const { panel } = makePanel()
    panel.startAnswer('Q1', 'Shown 1', 'a.ts')
    panel.appendText('A1')
    panel.finishAnswer()
    panel.startAnswer('Q2')
    panel.appendText('A2')
    panel.finishAnswer()
    expect(panel.getHistory()).toEqual([
      { role: 'user', content: 'Q1' },
      { role: 'assistant', content: 'A1' },
      { role: 'user', content: 'Q2' },
      { role: 'assistant', content: 'A2' },
    ])
  })
})

describe('DockPanel — showError', () => {
  it('renders the message as text, keeps finalized turns, re-enables actions', () => {
    const { panel, root } = makePanel()
    panel.startAnswer('Q1')
    panel.appendText('A1')
    panel.finishAnswer()
    panel.startAnswer('Q2')
    panel.showError('<b>boom</b>')
    const msg = q(root, '.answer .status-row.error .msg')
    expect(msg.textContent).toBe('<b>boom</b>')
    expect(msg.querySelector('b')).toBeNull()
    expect([...root.querySelectorAll('.turn-q')].some((el) => el.textContent === 'Q1')).toBe(true)
    expect(q<HTMLButtonElement>(root, '.btn.ask').disabled).toBe(false)
  })

  it('expands a collapsed dock so the error is visible', () => {
    const { panel } = makePanel()
    panel.showError('nope')
    expect(panel.isCollapsed()).toBe(false)
  })
})

describe('DockPanel — thread persistence', () => {
  it('getThread captures turns (with display + ref) and the draft', () => {
    const { panel, root } = makePanel()
    panel.startAnswer('Q', 'Shown', 'a.ts :1-2')
    panel.appendText('A')
    panel.finishAnswer()
    typeInto(composer(root), 'draft')
    expect(panel.getThread()).toEqual({
      turns: [
        { role: 'user', content: 'Q', display: 'Shown', ref: 'a.ts :1-2' },
        { role: 'assistant', content: 'A' },
      ],
      draft: 'draft',
      review: [],
    })
  })

  it('restoreThread renders turns + draft without firing onThreadChange or expanding', () => {
    const { panel, cb, root } = makePanel()
    cb.onThreadChange.mockClear()
    const state: ThreadState = {
      turns: [
        { role: 'user', content: 'Q', ref: 'whole PR' },
        { role: 'assistant', content: '**A**' },
      ],
      draft: 'half-typed',
      review: [],
    }
    panel.restoreThread(state)
    expect(q(root, '.turn-q .turn-ref').textContent).toBe('about whole PR')
    expect(q(root, '.turn-a strong').textContent).toBe('A')
    expect(composer(root).value).toBe('half-typed')
    expect(q(root, '.answer-actions').hidden).toBe(false)
    expect(cb.onThreadChange).not.toHaveBeenCalled()
    expect(panel.isCollapsed()).toBe(true)
  })

  it('restores threads saved by the old dock (no ref, with a review array)', () => {
    const { panel, root } = makePanel()
    panel.restoreThread({
      turns: [{ role: 'user', content: 'Q' }, { role: 'assistant', content: 'A' }],
      draft: '',
      review: [{ path: 'a.ts', line: 1, side: 'RIGHT', body: 'x' }],
    })
    expect(q(root, '.turn-q').textContent).toBe('Q')
    expect(q(root, '.turn-q .turn-ref')).toBeNull()
  })

  it('restoreThread with no turns keeps the placeholder', () => {
    const { panel, root } = makePanel()
    panel.restoreThread({ turns: [], draft: '', review: [] })
    expect(q(root, '.answer').classList.contains('placeholder')).toBe(true)
    expect(q(root, '.newthread').hidden).toBe(true)
  })

  it('New clears the thread and persists immediately', () => {
    const { panel, cb, root } = makePanel()
    panel.startAnswer('Q')
    panel.appendText('A')
    panel.finishAnswer()
    cb.onThreadChange.mockClear()
    q(root, '.newthread').click()
    expect(panel.getHistory()).toEqual([])
    expect(q(root, '.answer').classList.contains('placeholder')).toBe(true)
    expect(q(root, '.answer-actions').hidden).toBe(true)
    expect(cb.onThreadChange).toHaveBeenCalledWith(true)
  })
})

describe('DockPanel — redaction notice', () => {
  it('shows the count (singular/plural) and clears on the next ask', () => {
    const { panel, root } = makePanel()
    panel.startAnswer('q')
    panel.showRedactionNotice(1)
    expect(q(root, '.redaction-notice').hidden).toBe(false)
    expect(q(root, '.redaction-notice').textContent).toContain('1 likely secret ')
    panel.showRedactionNotice(3)
    expect(q(root, '.redaction-notice').textContent).toContain('secrets')
    panel.startAnswer('again')
    expect(q(root, '.redaction-notice').hidden).toBe(true)
  })

  it('does nothing for a count of 0', () => {
    const { panel, root } = makePanel()
    panel.showRedactionNotice(0)
    expect(q(root, '.redaction-notice').hidden).toBe(true)
  })
})

describe('DockPanel — Copy', () => {
  function withClipboard(writeText: ReturnType<typeof vi.fn>, fn: () => Promise<void> | void) {
    const original = (navigator as { clipboard?: unknown }).clipboard
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    return Promise.resolve(fn()).finally(() =>
      Object.defineProperty(navigator, 'clipboard', { value: original, configurable: true }),
    )
  }

  it('copies the raw markdown answer and flashes "Copied"', () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    return withClipboard(writeText, async () => {
      const { panel, root } = makePanel()
      panel.startAnswer('q')
      panel.appendText('copy me **raw**')
      panel.finishAnswer()
      q(root, '.copy-answer').click()
      expect(writeText).toHaveBeenCalledWith('copy me **raw**')
      await flush()
      expect(q(root, '.answer-actions .flash').textContent).toContain('Copied')
    })
  })

  it('flashes "Copy failed" when the clipboard rejects', () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'))
    return withClipboard(writeText, async () => {
      const { panel, root } = makePanel()
      panel.startAnswer('q')
      panel.appendText('x')
      panel.finishAnswer()
      q(root, '.copy-answer').click()
      await flush()
      expect(q(root, '.answer-actions .flash').textContent).toContain('Copy failed')
    })
  })

  it('is a no-op with no answer', () => {
    const writeText = vi.fn()
    return withClipboard(writeText, () => {
      const { root } = makePanel()
      q(root, '.copy-answer').click()
      expect(writeText).not.toHaveBeenCalled()
    })
  })
})

describe('DockPanel — resize', () => {
  /** Drag a resize handle from (x0,y0) by (dx,dy). The host reports `rect` as its start size. */
  function drag(root: ShadowRoot, host: HTMLElement, sel: string, dx: number, dy: number, rect = { width: 420, height: 600 }) {
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue({ ...rect } as DOMRect)
    const el = q(root, sel)
    const at = (type: string, x: number, y: number) =>
      el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y }))
    at('pointerdown', 500, 500)
    at('pointermove', 500 + dx, 500 + dy)
    at('pointerup', 500 + dx, 500 + dy)
  }

  it('dragging the left edge left widens the sidebar and persists the size', async () => {
    const { panel, root } = makePanel()
    q(root, '.launcher').click()
    drag(root, panel.host, '.rz-w', -100, 0)
    expect(panel.host.style.getPropertyValue('--w')).toBe('520px')
    expect(document.documentElement.style.marginRight).toBe('520px')
    await flush()
    expect(chromeStore.get(SIZE_KEY)).toEqual({ w: 520, h: null })
  })

  it('dragging the bottom edge down sets the height (clamped to the viewport)', () => {
    const { panel, root } = makePanel()
    q(root, '.launcher').click()
    drag(root, panel.host, '.rz-h', 0, 50)
    expect(panel.host.style.getPropertyValue('--h')).toBe('650px')
    drag(root, panel.host, '.rz-h', 0, 5000)
    expect(panel.host.style.getPropertyValue('--h')).toBe(`${TALL - 12}px`)
  })

  it('the corner handle sets both; width is clamped to a minimum', () => {
    const { panel, root } = makePanel()
    q(root, '.launcher').click()
    drag(root, panel.host, '.rz-wh', 400, 20)
    expect(panel.host.style.getPropertyValue('--w')).toBe('300px')
    expect(panel.host.style.getPropertyValue('--h')).toBe('620px')
  })

  it('double-clicking a handle resets that dimension to the default', () => {
    const { panel, root } = makePanel()
    q(root, '.launcher').click()
    drag(root, panel.host, '.rz-w', -100, 0)
    q(root, '.rz-w').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    expect(panel.host.style.getPropertyValue('--w')).toBe('')
    expect(document.documentElement.style.marginRight).toBe('420px')
  })

  it('restores a saved size on mount', async () => {
    chromeStore.set(SIZE_KEY, { w: 610, h: 500 })
    const { panel, root } = makePanel()
    await flush()
    q(root, '.launcher').click()
    expect(panel.host.style.getPropertyValue('--w')).toBe('610px')
    expect(panel.host.style.getPropertyValue('--h')).toBe('500px')
  })
})

describe('measureTopOffset', () => {
  function bar(position: string, rect: Partial<DOMRect>): HTMLElement {
    const el = document.createElement('div')
    el.style.position = position
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 0, width: 0, ...rect } as DOMRect)
    document.body.appendChild(el)
    return el
  }

  function stubElementsFromPoint(fn: (x: number, y: number) => Element[]) {
    Object.defineProperty(document, 'elementsFromPoint', { value: fn, configurable: true })
  }

  afterEach(() => {
    delete (document as { elementsFromPoint?: unknown }).elementsFromPoint
  })

  it('returns 0 when nothing is pinned to the top', () => {
    stubElementsFromPoint(() => [])
    expect(measureTopOffset()).toBe(0)
  })

  it('stacks the global header and the sticky PR header', () => {
    const global = bar('fixed', { top: 0, bottom: 64, width: WIDE })
    const sticky = bar('sticky', { top: 64, bottom: 120, width: WIDE })
    stubElementsFromPoint((_x, y) => (y < 64 ? [global] : y < 120 ? [sticky] : []))
    expect(measureTopOffset()).toBe(120)
  })

  it('ignores narrow sticky bars (per-file diff headers) and non-sticky elements', () => {
    const fileHeader = bar('sticky', { top: 0, bottom: 40, width: WIDE * 0.3 })
    const plain = bar('static', { top: 0, bottom: 80, width: WIDE })
    stubElementsFromPoint(() => [fileHeader, plain])
    expect(measureTopOffset()).toBe(0)
  })

  it('skips the excluded element (the dock itself)', () => {
    const dock = bar('fixed', { top: 0, bottom: 800, width: WIDE })
    stubElementsFromPoint(() => [dock])
    expect(measureTopOffset(dock)).toBe(0)
  })
})

// Provider A — the Anthropic API backend.
//
// Uses the official @anthropic-ai/sdk. Two browser-context notes:
//  - `dangerouslyAllowBrowser: true` disables the SDK's "don't run in a browser"
//    guard (harmless in a service worker, where there's no `window`).
//  - the `anthropic-dangerous-direct-browser-access` header is required for the
//    API to accept a request that carries an extension Origin; we set it
//    explicitly so it's present regardless of how the SDK detects the runtime.

import Anthropic from '@anthropic-ai/sdk'
import type { AskRequest, Chunk } from '../../shared/types'
import { getSettings } from '../../shared/storage'
import { buildUserContent } from '../../shared/prompt'
import type { LlmProvider } from './types'

const SYSTEM_PROMPT = [
  'You are an expert code reviewer helping a human reviewer inside a GitHub pull request.',
  'The reviewer highlights code in the diff and asks about it.',
  '',
  'How to answer:',
  '- Lead with the answer in the first sentence. No preamble, no restating the question.',
  '- Keep it short: 2-5 sentences or a few bullets. Go longer only if the reviewer asks for detail.',
  '- Use plain, everyday words. Prefer short words and short sentences. Keep technical terms exact.',
  '- Skip filler and hedging ("basically", "it seems", "you might want to consider").',
  '- Show code only when it is the fix, and keep it to the changed lines.',
  '- If you find a bug or risk, name it and the fix in one line each.',
  '',
  'Base answers on the provided code and diff. Use the PR title/description to check whether',
  'the change does what it claims. If the context is not enough, say in one line what you need.',
  'Use GitHub-flavored markdown.',
].join('\n')

function buildMessages(req: AskRequest): Anthropic.MessageParam[] {
  const messages: Anthropic.MessageParam[] = (req.history ?? []).map((turn) => ({
    role: turn.role,
    content: turn.content,
  }))
  messages.push({ role: 'user', content: buildUserContent(req) })
  return messages
}

export class AnthropicProvider implements LlmProvider {
  readonly id = 'anthropic-api' as const

  async isAvailable(): Promise<boolean> {
    const { anthropicApiKey } = await getSettings()
    return anthropicApiKey.trim().length > 0
  }

  async *ask(req: AskRequest, signal: AbortSignal): AsyncIterable<Chunk> {
    const { anthropicApiKey, model } = await getSettings()
    if (!anthropicApiKey.trim()) {
      yield { type: 'error', message: 'No Anthropic API key set. Add one in the extension options.' }
      return
    }

    const client = new Anthropic({
      apiKey: anthropicApiKey,
      dangerouslyAllowBrowser: true,
      defaultHeaders: { 'anthropic-dangerous-direct-browser-access': 'true' },
    })

    try {
      const stream = client.messages.stream(
        {
          model: model || 'claude-opus-5-5',
          max_tokens: 16000,
          thinking: { type: 'adaptive' },
          system: SYSTEM_PROMPT,
          messages: buildMessages(req),
        },
        { signal },
      )

      for await (const event of stream) {
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
          yield { type: 'text', delta: event.delta.text }
        }
      }
      yield { type: 'done' }
    } catch (err) {
      if (signal.aborted) return // caller cancelled; not an error to surface
      const message =
        err instanceof Anthropic.APIError
          ? `Anthropic API error${err.status ? ` ${err.status}` : ''}: ${err.message}`
          : err instanceof Error
            ? err.message
            : String(err)
      yield { type: 'error', message }
    }
  }
}

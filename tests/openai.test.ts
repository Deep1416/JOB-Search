import { describe, expect, it, vi } from 'vitest'

const create = vi.fn()
vi.mock('openai', () => ({
  default: class {
    chat = { completions: { create } }
  }
}))

process.env.OPENAI_API_KEY = 'sk-test'
delete process.env.OPENAI_MODEL
const { aiJson, aiProvider, aiModel } = await import('../src/ai.ts')

const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false }

describe('OpenAI provider', () => {
  it('is used when OPENAI_API_KEY is set, with strict JSON-schema output', async () => {
    expect(aiProvider()).toBe('openai')
    expect(aiModel()).toBe('gpt-4.1-mini')
    create.mockResolvedValueOnce({ choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}', refusal: null } }] })
    await expect(aiJson({ system: 'sys', user: 'hello', schema })).resolves.toEqual({ ok: true })
    const req = create.mock.calls[0][0]
    expect(req.model).toBe('gpt-4.1-mini')
    expect(req.messages).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hello' }
    ])
    expect(req.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'result', strict: true, schema } })
  })

  it('reports refusals and truncated answers', async () => {
    create.mockResolvedValueOnce({ choices: [{ finish_reason: 'stop', message: { content: null, refusal: 'I cannot help with that.' } }] })
    await expect(aiJson({ system: 's', user: 'u', schema })).rejects.toThrow('declined')
    create.mockResolvedValueOnce({ choices: [{ finish_reason: 'length', message: { content: '{"ok":', refusal: null } }] })
    await expect(aiJson({ system: 's', user: 'u', schema })).rejects.toThrow('cut off')
  })
})

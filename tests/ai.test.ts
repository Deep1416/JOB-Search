import { describe, expect, it, vi } from 'vitest'
import type { ScoredJob } from '../src/types.ts'

const create = vi.fn()
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    beta = { messages: { create } }
  }
}))

delete process.env.OPENAI_API_KEY
const { rankWithAi } = await import('../src/ai.ts')

function scored(id: string, score: number): ScoredJob {
  return {
    id,
    title: `Engineer ${id}`,
    company: 'Acme',
    location: 'Pune',
    remote: false,
    url: 'https://example.com',
    postedAt: 0,
    description: 'React and Node.js',
    source: 'Test',
    kind: 'career-page',
    roles: ['sde'],
    score,
    matchedSkills: [],
    missingSkills: [],
    seniority: 'fit',
    ageHours: 1,
    isNew: false
  }
}

const profile = { name: null, skills: ['React'], yearsExperience: 3, suggestedRoles: ['sde' as const] }

describe('rankWithAi', () => {
  it('sends the resume and jobs with structured output and re-sorts by AI score', async () => {
    create.mockResolvedValueOnce({
      stop_reason: 'end_turn',
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            rankings: [
              { id: 'a', score: 40, verdict: 'skip', reason: 'Needs 8 years of Java.' },
              { id: 'b', score: 91, verdict: 'apply', reason: 'Strong React and Node.js match.' }
            ]
          })
        }
      ]
    })
    const out = await rankWithAi('resume text', profile, [scored('a', 80), scored('b', 60)])
    expect(out.map((j) => [j.id, j.score, j.ai?.verdict])).toEqual([
      ['b', 91, 'apply'],
      ['a', 40, 'skip']
    ])
    const req = create.mock.calls[0][0]
    expect(req.model).toBe('claude-opus-5-5')
    expect(req.fallbacks).toBe('default')
    expect(req.betas).toEqual(['server-side-fallback-2026-07-01'])
    expect(req.output_config.format.type).toBe('json_schema')
    expect(req.messages[0].content).toContain('resume text')
    expect(req.messages[0].content).toContain('<job id="b">')
  })

  it('reports refusals instead of parsing empty content', async () => {
    create.mockResolvedValueOnce({ stop_reason: 'refusal', content: [] })
    await expect(rankWithAi('r', profile, [scored('a', 1)])).rejects.toThrow('declined')
  })
})

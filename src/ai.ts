import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'
import type { Profile, ScoredJob } from './types.ts'

const CLAUDE_MODEL = 'claude-opus-5-5'
/** Override with OPENAI_MODEL in .env. */
const OPENAI_MODEL = 'gpt-4.1-mini'
/** Only the best keyword matches are sent to the model. */
export const AI_RANK_LIMIT = 30
const DESCRIPTION_CHARS = 2500

const SCHEMA = {
  type: 'object',
  properties: {
    rankings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          score: { type: 'integer', description: '0-100 fit of this candidate for this job' },
          verdict: { type: 'string', enum: ['apply', 'maybe', 'skip'] },
          reason: { type: 'string', description: 'One sentence a job seeker can act on' }
        },
        required: ['id', 'score', 'verdict', 'reason'],
        additionalProperties: false
      }
    }
  },
  required: ['rankings'],
  additionalProperties: false
} as const

const SYSTEM = `You help a software developer decide which fresh job postings to apply to today.
Judge each job against the candidate's resume: required skills and stack, years of experience asked for versus what the candidate has, seniority, and location or remote eligibility for someone based in India.
Score 80-100 when the candidate meets nearly all requirements, 50-79 when it is a reasonable stretch, below 50 when key requirements are missing or the job is not open to them.
Verdict "apply" for strong fits, "maybe" for stretches worth a look, "skip" otherwise. Keep each reason to one specific sentence, e.g. which requirement is missing or which strength matches.
Return one ranking for every job id you are given.`

export type AiProvider = 'openai' | 'anthropic'

/** OpenAI when OPENAI_API_KEY is set, otherwise Claude when its key is set. */
export function aiProvider(): AiProvider | null {
  if (process.env.OPENAI_API_KEY) return 'openai'
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) return 'anthropic'
  return null
}

export function aiModel(): string | null {
  const provider = aiProvider()
  return provider === 'openai' ? (process.env.OPENAI_MODEL || OPENAI_MODEL) : provider === 'anthropic' ? CLAUDE_MODEL : null
}

interface JsonRequest {
  system: string
  user: string
  schema: object
  effort?: 'low' | 'medium' | 'high'
}

/**
 * One request that must return JSON matching `schema` (structured output),
 * sent to whichever provider is configured. A refusal or a truncated
 * answer throws.
 */
export function aiJson<T>(req: JsonRequest): Promise<T> {
  return aiProvider() === 'openai' ? openaiJson<T>(req) : claudeJson<T>(req)
}

async function openaiJson<T>(req: JsonRequest): Promise<T> {
  const completion = await new OpenAI().chat.completions.create({
    model: process.env.OPENAI_MODEL || OPENAI_MODEL,
    messages: [
      { role: 'system', content: req.system },
      { role: 'user', content: req.user }
    ],
    response_format: { type: 'json_schema', json_schema: { name: 'result', strict: true, schema: req.schema as Record<string, unknown> } }
  })
  const choice = completion.choices[0]
  if (choice?.message.refusal) throw new Error(`OpenAI declined this request: ${choice.message.refusal}`)
  if (choice?.finish_reason === 'length') throw new Error('The AI response was cut off.')
  return JSON.parse(choice?.message.content ?? '') as T
}

/** Claude, with refusals retried server-side on a fallback model. */
async function claudeJson<T>(req: JsonRequest): Promise<T> {
  const response = await new Anthropic().beta.messages.create({
    model: CLAUDE_MODEL,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: req.effort ?? 'medium', format: { type: 'json_schema', schema: req.schema as Record<string, unknown> } },
    system: req.system,
    messages: [{ role: 'user', content: req.user }]
  })
  if (response.stop_reason === 'refusal') throw new Error('Claude declined this request.')
  if (response.stop_reason === 'max_tokens') throw new Error('The AI response was cut off.')
  const text = response.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('')
  return JSON.parse(text) as T
}

export function aiAvailable(): boolean {
  return aiProvider() !== null
}

/**
 * Re-scores the top keyword matches with Claude. Jobs below the cut keep
 * their keyword score. Returns the jobs re-sorted by the new score.
 */
export async function rankWithAi(resume: string, profile: Profile, jobs: ScoredJob[]): Promise<ScoredJob[]> {
  const top = jobs.slice(0, AI_RANK_LIMIT)
  if (top.length === 0) return jobs

  const listing = top
    .map(
      (j) =>
        `<job id="${j.id}">\nTitle: ${j.title}\nCompany: ${j.company}\nLocation: ${j.location || 'not stated'}${j.remote ? ' (remote)' : ''}\n` +
        `Description (first ${DESCRIPTION_CHARS} characters):\n${j.description.slice(0, DESCRIPTION_CHARS)}\n</job>`
    )
    .join('\n\n')

  const parsed = await aiJson<{ rankings: { id: string; score: number; verdict: 'apply' | 'maybe' | 'skip'; reason: string }[] }>({
    system: SYSTEM,
    user:
      `<resume years_experience="${profile.yearsExperience ?? 'unknown'}">\n${resume}\n</resume>\n\n` +
      `Rank these ${top.length} jobs:\n\n${listing}`,
    schema: SCHEMA
  })
  const byId = new Map(parsed.rankings.map((r) => [r.id, r]))

  const ranked = jobs.map((j) => {
    const r = byId.get(j.id)
    if (!r) return j
    const score = Math.max(0, Math.min(100, Math.round(r.score)))
    return { ...j, score, ai: { score, verdict: r.verdict, reason: r.reason } }
  })
  // AI-ranked jobs first (they were the best keyword matches), then the rest.
  return ranked.sort((a, b) => Number(Boolean(b.ai)) - Number(Boolean(a.ai)) || b.score - a.score)
}

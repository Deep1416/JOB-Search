import { aiJson } from './ai.ts'
import type { MasterResume } from './types.ts'

const str = { type: 'string' } as const
const strs = { type: 'array', items: str } as const
const obj = (properties: Record<string, object>) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false
})

export const MASTER_SCHEMA = obj({
  contact: obj({ name: str, email: str, phone: str, location: str, links: strs }),
  headline: str,
  summary: str,
  skills: { type: 'array', items: obj({ category: str, items: strs }) },
  experience: { type: 'array', items: obj({ company: str, title: str, location: str, start: str, end: str, bullets: strs }) },
  projects: { type: 'array', items: obj({ name: str, tech: str, bullets: strs }) },
  education: { type: 'array', items: obj({ degree: str, institution: str, dates: str, details: str }) },
  achievements: strs
})

const SYSTEM = `Convert a resume into structured JSON. Copy text exactly as written: do not reword, summarise, correct, or add anything. Use an empty string or empty list for anything the resume does not contain. Keep experience and projects in the resume's order.`

/** The structured "master" resume that every tailored version is built from. */
export function parseMasterResume(text: string): Promise<MasterResume> {
  return aiJson<MasterResume>({ system: SYSTEM, user: `<resume>\n${text}\n</resume>`, schema: MASTER_SCHEMA, effort: 'low' })
}

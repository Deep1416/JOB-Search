import { getJson, toEpochMs } from '../sources/http.ts'
import type { ScoredJob } from '../types.ts'

/**
 * One adapter per applicant tracking system whose hosted application form the
 * app can fill and submit. Anything else (Workday, LinkedIn, Naukri, company
 * built forms, aggregators) goes to manual review.
 */
export interface ApplicationAdapter {
  name: string
  matches(url: URL): boolean
  /** The page that holds the form. */
  formUrl(url: URL): string
  /** The posting's id in the tracking system, when the URL has one. */
  requisitionId(url: URL): string | null
  /** The final submit button. */
  submitSelector: string
  /** Whether the page after Submit is a genuine confirmation. */
  confirmed(url: string, text: string): boolean
  /**
   * When the employer first published the posting, from the tracking
   * system's public API (never the last-updated time). Null if not available.
   */
  firstPublished(url: URL): Promise<number | null>
}

export const CONFIRMATION_TEXT =
  /thank you for (applying|your application|your interest)|application (has been |was )?(submitted|received)|we('ve| have) received your application|thanks for applying/i

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

const withSuffix = (url: URL, suffix: string): string => {
  const u = new URL(url)
  u.search = ''
  u.hash = ''
  if (!u.pathname.endsWith(suffix)) u.pathname = u.pathname.replace(/\/$/, '') + suffix
  return u.toString()
}

export const ADAPTERS: ApplicationAdapter[] = [
  {
    name: 'Greenhouse',
    matches: (u) => /(^|\.)greenhouse\.io$/.test(u.hostname) && /\/jobs\/\d+/.test(u.pathname),
    formUrl: (u) => u.toString(),
    requisitionId: (u) => u.pathname.match(/\/jobs\/(\d+)/)?.[1] ?? u.searchParams.get('gh_jid'),
    submitSelector: 'button[type="submit"]:has-text("Submit"), input[type="submit"], #submit_app',
    confirmed: (url, text) => /\/confirmation/.test(url) || CONFIRMATION_TEXT.test(text),
    firstPublished: async (u) => {
      const [, slug, id] = u.pathname.match(/^\/([^/]+)\/jobs\/(\d+)/) ?? []
      if (!slug || !id) return null
      const job = await getJson<{ first_published?: string }>(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs/${id}`)
      return job.first_published ? toEpochMs(job.first_published) || null : null
    }
  },
  {
    name: 'Lever',
    matches: (u) => /^jobs(\.eu)?\.lever\.co$/.test(u.hostname) && UUID.test(u.pathname),
    formUrl: (u) => withSuffix(u, '/apply'),
    requisitionId: (u) => u.pathname.match(UUID)?.[0].toLowerCase() ?? null,
    submitSelector: '#btn-submit, button[type="submit"]:has-text("Submit")',
    confirmed: (url, text) => /\/thanks/.test(url) || CONFIRMATION_TEXT.test(text),
    firstPublished: async (u) => {
      const slug = u.pathname.split('/')[1]
      const id = u.pathname.match(UUID)?.[0]
      if (!slug || !id) return null
      const posting = await getJson<{ createdAt?: number }>(`https://api.lever.co/v0/postings/${encodeURIComponent(slug)}/${id}`)
      return posting.createdAt ?? null
    }
  },
  {
    name: 'Ashby',
    matches: (u) => u.hostname === 'jobs.ashbyhq.com' && UUID.test(u.pathname),
    formUrl: (u) => withSuffix(u, '/application'),
    requisitionId: (u) => u.pathname.match(UUID)?.[0].toLowerCase() ?? null,
    submitSelector: 'button:has-text("Submit Application"), button[type="submit"]:has-text("Submit")',
    confirmed: (_url, text) => CONFIRMATION_TEXT.test(text),
    firstPublished: async (u) => {
      const slug = u.pathname.split('/')[1]
      const id = u.pathname.match(UUID)?.[0].toLowerCase()
      if (!slug || !id) return null
      const board = await getJson<{ jobs?: { id: string; publishedAt?: string }[] }>(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}`)
      const job = board.jobs?.find((j) => j.id.toLowerCase() === id)
      return job?.publishedAt ? toEpochMs(job.publishedAt) || null : null
    }
  }
]

/**
 * Systems the app finds jobs on but does not submit to, with what was seen
 * when their live application forms were inspected (November 2026).
 */
export const MANUAL_ONLY: Record<string, string> = {
  SmartRecruiters: 'Application pages are behind DataDome bot protection, which must not be bypassed',
  Workable: 'Application forms load Cloudflare Turnstile bot protection',
  Recruitee: 'Forms are on company domains behind an extra "Apply now" step, so they cannot be identified reliably',
  'LinkedIn / Naukri / Indeed': 'Their terms do not allow automated applying',
  'Workday and company-built sites': 'Every site is different; no verified adapter'
}

function parse(url: string): URL | null {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' || u.protocol === 'http:' ? u : null
  } catch {
    return null
  }
}

/** The supported employer form for a job: its own URL, or a career-page link among its other links. */
export function adapterFor(job: Pick<ScoredJob, 'url' | 'links'>): { adapter: ApplicationAdapter; url: URL } | null {
  for (const link of [job.url, ...(job.links ?? [])]) {
    const url = parse(link)
    const adapter = url && ADAPTERS.find((a) => a.matches(url))
    if (url && adapter) return { adapter, url }
  }
  return null
}

/** The URL with tracking parameters, fragments and form suffixes removed. */
export function canonicalUrl(url: string): string | null {
  const u = parse(url)
  if (!u) return null
  return `${u.hostname.replace(/^www\./, '')}${u.pathname.replace(/\/(apply|application)\/?$/, '').replace(/\/$/, '')}`.toLowerCase()
}

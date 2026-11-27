import { titleRoles } from '../match.ts'
import type { RawJob } from '../types.ts'
import { getJson, htmlToText, mapLimit, toEpochMs } from './http.ts'

/**
 * Company career pages. Most tech companies host their careers page on one
 * of these applicant-tracking systems, which publish every open job through
 * a public, documented JSON API.
 */
export type Ats = 'greenhouse' | 'lever' | 'ashby' | 'smartrecruiters' | 'workable' | 'recruitee'

export const ATS_NAMES: Record<Ats, string> = {
  greenhouse: 'Greenhouse',
  lever: 'Lever',
  ashby: 'Ashby',
  smartrecruiters: 'SmartRecruiters',
  workable: 'Workable',
  recruitee: 'Recruitee'
}

export interface Company {
  name: string
  ats: Ats
  /** The company's board name in the ATS URL, e.g. jobs.lever.co/<slug>. */
  slug: string
}

interface GreenhouseJob {
  id: number
  title: string
  absolute_url: string
  location?: { name?: string }
  first_published?: string
  updated_at?: string
  content?: string
}

async function greenhouse(c: Company): Promise<RawJob[]> {
  const data = await getJson<{ jobs: GreenhouseJob[] }>(`https://boards-api.greenhouse.io/v1/boards/${c.slug}/jobs?content=true`)
  return data.jobs.map((j) => {
    const location = j.location?.name ?? ''
    return {
      id: `gh-${c.slug}-${j.id}`,
      title: j.title,
      company: c.name,
      location,
      remote: /remote/i.test(location),
      url: j.absolute_url,
      postedAt: toEpochMs(j.first_published ?? j.updated_at),
      postedAtSource: j.first_published ? 'employer' : 'updated',
      description: htmlToText(j.content),
      source: `${c.name} careers (Greenhouse)`,
      kind: 'career-page'
    }
  })
}

interface LeverJob {
  id: string
  text: string
  hostedUrl: string
  createdAt: number
  country?: string
  workplaceType?: string
  categories?: { location?: string; allLocations?: string[] }
  descriptionPlain?: string
  lists?: { text: string; content: string }[]
  additionalPlain?: string
}

async function lever(c: Company): Promise<RawJob[]> {
  const data = await getJson<LeverJob[]>(`https://api.lever.co/v0/postings/${c.slug}?mode=json`)
  return data.map((j) => {
    const location = [j.categories?.allLocations?.join(' / ') || j.categories?.location, j.country === 'IN' ? 'India' : '']
      .filter(Boolean)
      .join(', ')
    return {
      id: `lv-${c.slug}-${j.id}`,
      title: j.text,
      company: c.name,
      location,
      remote: j.workplaceType === 'remote' || /remote/i.test(location),
      url: j.hostedUrl,
      postedAt: toEpochMs(j.createdAt),
      postedAtSource: 'employer',
      description: [j.descriptionPlain, ...(j.lists ?? []).map((l) => `${l.text}\n${htmlToText(l.content)}`), j.additionalPlain]
        .filter(Boolean)
        .join('\n'),
      source: `${c.name} careers (Lever)`,
      kind: 'career-page'
    }
  })
}

interface AshbyJob {
  id: string
  title: string
  jobUrl: string
  location?: string
  secondaryLocations?: { location?: string }[]
  isRemote?: boolean
  publishedAt?: string
  descriptionPlain?: string
  address?: { postalAddress?: { addressCountry?: string } }
  compensation?: { compensationTierSummary?: string | null }
}

async function ashby(c: Company): Promise<RawJob[]> {
  const data = await getJson<{ jobs: AshbyJob[] }>(`https://api.ashbyhq.com/posting-api/job-board/${c.slug}?includeCompensation=true`)
  return data.jobs.map((j) => {
    const location = [j.location, ...(j.secondaryLocations ?? []).map((s) => s.location), j.address?.postalAddress?.addressCountry]
      .filter(Boolean)
      .filter((v, i, a) => a.indexOf(v) === i)
      .join(', ')
    return {
      id: `ab-${c.slug}-${j.id}`,
      title: j.title,
      company: c.name,
      location,
      remote: Boolean(j.isRemote),
      url: j.jobUrl,
      postedAt: toEpochMs(j.publishedAt),
      postedAtSource: 'employer',
      description: j.descriptionPlain ?? '',
      source: `${c.name} careers (Ashby)`,
      kind: 'career-page',
      ...(j.compensation?.compensationTierSummary ? { salary: j.compensation.compensationTierSummary } : {})
    }
  })
}

const DAY = 86_400_000

interface SmartRecruitersPosting {
  id: string
  name: string
  releasedDate?: string
  location?: { fullLocation?: string; city?: string; country?: string; remote?: boolean }
}

/**
 * SmartRecruiters lists postings without descriptions, so descriptions are
 * fetched only for recent jobs in the selected roles. Large employers list
 * thousands of jobs, so only their India postings are read.
 */
async function smartrecruiters(c: Company): Promise<RawJob[]> {
  const base = `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(c.slug)}/postings`
  const list = await getJson<{ content: SmartRecruitersPosting[] }>(`${base}?limit=100&country=in`)
  const relevant = list.content.filter((p) => Date.now() - toEpochMs(p.releasedDate) < 8 * DAY && titleRoles(p.name).length > 0).slice(0, 15)
  const details = await mapLimit(relevant, 4, (p) =>
    getJson<{ postingUrl?: string; jobAd?: { sections?: Record<string, { text?: string }> } }>(`${base}/${p.id}`).catch(() => null)
  )
  return relevant.map((p, i) => {
    const d = details[i]
    const location = (p.location?.fullLocation ?? [p.location?.city, p.location?.country === 'in' ? 'India' : p.location?.country].filter(Boolean).join(', '))
      // Empty parts appear as "Hyderabad, , India".
      .replace(/,(\s*,)+/g, ',')
    return {
      id: `sr-${c.slug}-${p.id}`,
      title: p.name,
      company: c.name,
      location,
      remote: Boolean(p.location?.remote),
      url: d?.postingUrl ?? `https://jobs.smartrecruiters.com/${c.slug}/${p.id}`,
      postedAt: toEpochMs(p.releasedDate),
      postedAtSource: 'employer',
      description: Object.values(d?.jobAd?.sections ?? {}).map((s) => htmlToText(s.text)).join('\n'),
      source: `${c.name} careers (SmartRecruiters)`,
      kind: 'career-page'
    }
  })
}

interface WorkableJob {
  title: string
  shortcode: string
  telecommuting?: boolean
  url: string
  published_on?: string
  city?: string
  state?: string
  country?: string
  description?: string
}

async function workable(c: Company): Promise<RawJob[]> {
  const data = await getJson<{ jobs?: WorkableJob[] }>(`https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(c.slug)}?details=true`)
  return (data.jobs ?? []).map((j) => ({
    id: `wk-${c.slug}-${j.shortcode}`,
    title: j.title,
    company: c.name,
    location: [j.city, j.state, j.country].filter(Boolean).join(', '),
    remote: Boolean(j.telecommuting),
    url: j.url,
    postedAt: toEpochMs(j.published_on),
    // Usually a date without a time.
    postedAtSource: /\d{1,2}:\d{2}/.test(j.published_on ?? '') ? 'employer' : 'employer-date-only',
    description: htmlToText(j.description),
    source: `${c.name} careers (Workable)`,
    kind: 'career-page'
  }))
}

interface RecruiteeOffer {
  id: number
  title: string
  company_name?: string
  location?: string
  city?: string
  country?: string
  remote?: boolean
  careers_url: string
  published_at?: string
  description?: string
  requirements?: string
}

async function recruitee(c: Company): Promise<RawJob[]> {
  const data = await getJson<{ offers?: RecruiteeOffer[] }>(`https://${encodeURIComponent(c.slug)}.recruitee.com/api/offers/`)
  return (data.offers ?? []).map((o) => ({
    id: `rc-${c.slug}-${o.id}`,
    title: o.title,
    company: o.company_name || c.name,
    location: o.location || [o.city, o.country].filter(Boolean).join(', '),
    remote: Boolean(o.remote),
    url: o.careers_url,
    postedAt: toEpochMs(o.published_at),
    postedAtSource: 'employer',
    description: `${htmlToText(o.description)}\n${htmlToText(o.requirements)}`,
    source: `${c.name} careers (Recruitee)`,
    kind: 'career-page'
  }))
}

const SLUG_STOPWORDS = new Set(['embed', 'j', 'api', 'jobs', 'careers', 'job', 'apply', 'www', 'app'])

/**
 * Recognises a careers-page link on a supported system and returns the
 * company's board. Used to discover new companies from job links.
 */
export function detectBoard(link: string): { ats: Ats; slug: string } | null {
  let url: URL
  try {
    url = new URL(link)
  } catch {
    return null
  }
  const host = url.hostname.toLowerCase()
  const first = decodeURIComponent(url.pathname.split('/').filter(Boolean)[0] ?? '')
  let found: { ats: Ats; slug: string } | null = null
  if (/^(job-)?boards(\.eu)?\.greenhouse\.io$/.test(host)) found = { ats: 'greenhouse', slug: url.searchParams.get('for') ?? first }
  else if (host === 'jobs.lever.co') found = { ats: 'lever', slug: first }
  else if (host === 'jobs.ashbyhq.com') found = { ats: 'ashby', slug: first }
  else if (host === 'jobs.smartrecruiters.com' || host === 'careers.smartrecruiters.com') found = { ats: 'smartrecruiters', slug: first }
  else if (host === 'apply.workable.com') found = { ats: 'workable', slug: first }
  else if (host.endsWith('.recruitee.com')) found = { ats: 'recruitee', slug: host.split('.')[0] }
  if (!found || !/^[\w.-]{2,60}$/.test(found.slug) || SLUG_STOPWORDS.has(found.slug.toLowerCase())) return null
  return found
}

export function fetchCareerPage(c: Company): Promise<RawJob[]> {
  switch (c.ats) {
    case 'greenhouse':
      return greenhouse(c)
    case 'lever':
      return lever(c)
    case 'ashby':
      return ashby(c)
    case 'smartrecruiters':
      return smartrecruiters(c)
    case 'workable':
      return workable(c)
    case 'recruitee':
      return recruitee(c)
  }
}

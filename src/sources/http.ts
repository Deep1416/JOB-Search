const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) job-finder/1.0'

export async function getJson<T = unknown>(url: string, init: RequestInit = {}, timeoutMs = 20_000): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { 'user-agent': USER_AGENT, accept: 'application/json', ...init.headers },
    signal: AbortSignal.timeout(timeoutMs)
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`)
  return (await res.json()) as T
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" }

/** HTML (possibly entity-encoded, as Greenhouse returns it) to plain text. */
export function htmlToText(html: unknown, max = 20_000): string {
  if (typeof html !== 'string') return ''
  const decode = (s: string): string => s.replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/g, (_, e: string) => ENTITIES[e])
  return decode(decode(html).replace(/<(br|\/p|\/li|\/h\d|\/div)\s*\/?>/gi, '\n').replace(/<[^>]*>/g, ' '))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim()
    .slice(0, max)
}

/** Parses an ISO date, epoch seconds or epoch milliseconds. */
export function toEpochMs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value
  if (typeof value === 'string') {
    // Dates without a time zone are UTC; "… UTC" / "… GMT" parse as written.
    const t = /[zZ]$|[+-]\d\d:?\d\d$|\b(UTC|GMT)\b/.test(value) ? Date.parse(value) : Date.parse(`${value}Z`)
    if (Number.isFinite(t)) return t
    const loose = Date.parse(value)
    if (Number.isFinite(loose)) return loose
  }
  return 0
}

/** Runs tasks with at most `limit` in flight. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++
      results[i] = await fn(items[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

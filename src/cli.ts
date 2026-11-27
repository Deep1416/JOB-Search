import { readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { parseArgs } from 'node:util'
import { getSettings, saveSettings } from './db.ts'
import { runDiscovery } from './engine.ts'
import { DATA_DIR, loadResume, saveResume, toCsv } from './finder.ts'
import { resumeText } from './resume.ts'
import { ROLES, type LocationMode, type Role } from './types.ts'

try {
  process.loadEnvFile()
} catch {
  // .env is optional
}

const HELP = `Usage: npm run find -- [options]

  --resume <file>      PDF, DOCX or TXT resume (remembered for next time)
  --roles <list>       sde,frontend,backend,fullstack (default: from the resume)
  --location <mode>    india+remote | india | remote | anywhere (default: india+remote)
  --hours <n>          only jobs posted in the last n hours (default: 24)
  --senior             include Staff / Principal / Lead roles
  --no-ai              keyword matching only
  --limit <n>          rows to print (default: 30)`

const { values } = parseArgs({
  options: {
    resume: { type: 'string' },
    roles: { type: 'string' },
    location: { type: 'string', default: 'india+remote' },
    hours: { type: 'string', default: '24' },
    senior: { type: 'boolean', default: false },
    'no-ai': { type: 'boolean', default: false },
    limit: { type: 'string', default: '30' },
    help: { type: 'boolean', short: 'h', default: false }
  }
})

if (values.help) {
  console.log(HELP)
  process.exit(0)
}

const resume = values.resume ? saveResume(basename(values.resume), await resumeText(readFileSync(values.resume), values.resume)) : loadResume()
if (!resume) {
  console.error('No resume yet. Run with --resume <file>.\n\n' + HELP)
  process.exit(1)
}

const roles = (values.roles ? values.roles.split(',').map((r) => r.trim()) : resume.profile.suggestedRoles) as Role[]
if (roles.some((r) => !ROLES.includes(r))) {
  console.error(`--roles must be a list of: ${ROLES.join(', ')}`)
  process.exit(1)
}
const location = values.location as LocationMode
if (!['india+remote', 'india', 'remote', 'anywhere'].includes(location)) {
  console.error('--location must be india+remote, india, remote or anywhere')
  process.exit(1)
}
const hours = Number(values.hours)
if (!(hours > 0 && hours <= 720)) {
  console.error('--hours must be between 1 and 720')
  process.exit(1)
}

const { profile } = resume
console.log(`Resume: ${resume.fileName}${profile.name ? ` (${profile.name})` : ''}, ${profile.yearsExperience ?? '?'} years`)
console.log(`Skills: ${profile.skills.join(', ')}`)
console.log(`Searching ${roles.join(', ')} jobs, ${location}, posted in the last ${hours} h…\n`)

// The CLI search becomes the saved search used by the dashboard and scheduler.
const settings = getSettings()
saveSettings({ ...settings, search: { ...settings.search, roles, location, hours, includeSenior: values.senior } })
if (values['no-ai']) {
  delete process.env.OPENAI_API_KEY
  delete process.env.ANTHROPIC_API_KEY
}
const result = await runDiscovery()

const failed = result.sources.filter((s) => s.error)
console.log(`Scanned ${result.scanned} jobs from ${result.sources.length - failed.length} sources; ${result.jobs.length} match, ${result.added} new.`)
for (const s of failed) console.log(`  skipped ${s.source}: ${s.error}`)
console.log()

for (const j of result.jobs.slice(0, Number(values.limit) || 30)) {
  const tags = [j.isNew ? 'NEW' : '', j.seniority === 'stretch' ? 'stretch' : '', j.ai?.verdict ?? ''].filter(Boolean).join(' ')
  console.log(`${String(j.score).padStart(3)}  ${j.title} — ${j.company}${tags ? `  [${tags}]` : ''}`)
  console.log(`     ${j.location || 'Location not stated'}${j.remote ? ' · remote' : ''} · ${Math.round(j.ageHours)} h ago · ${j.source}`)
  if (j.ai) console.log(`     ${j.ai.reason}`)
  else if (j.matchedSkills.length) console.log(`     Matches: ${j.matchedSkills.join(', ')}`)
  console.log(`     ${j.url}\n`)
}

const csv = join(DATA_DIR, `jobs-${new Date().toISOString().slice(0, 10)}.csv`)
writeFileSync(csv, toCsv(result))
console.log(`All ${result.jobs.length} jobs saved to ${csv}`)

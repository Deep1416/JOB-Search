'use strict'

// ---------------------------------------------------------------------------
// Helpers

const $ = (sel, root = document) => root.querySelector(sel)
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const safeUrl = (u) => (/^https?:\/\//i.test(u ?? '') ? u : '#')
const fmt = (ts) => (ts ? new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—')
const day = (ts) => (ts ? new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric' }) : '—')
const label = (s) => String(s ?? '').replace(/_/g, ' ')
function ago(hours) {
  if (hours < 1) return 'just now'
  if (hours < 48) return `${Math.round(hours)} h ago`
  return `${Math.round(hours / 24)} d ago`
}
const scoreCls = (n) => (n >= 70 ? 'hi' : n >= 50 ? 'mid' : '')
/** An unrounded score shown to one decimal place. */
const pct = (n) => (n === undefined || n === null ? '<span class="muted">—</span>' : `<span class="score ${scoreCls(n)}">${Math.round(n * 10) / 10}</span>`)
const gain = (a, b) => (a === null || b === null || a === undefined || b === undefined ? '' : `<span class="small ${b > a ? '' : 'muted'}" style="color:${b > a ? 'var(--good)' : ''}">${b >= a ? '+' : ''}${Math.round((b - a) * 10) / 10}</span>`)
const score = (n) => (n === undefined || n === null ? '<span class="muted">—</span>' : `<span class="score ${scoreCls(n)}">${n}</span>`)

const STATUS_PILL = {
  pending_approval: 'warn', approved: 'accent', applied: 'accent', interview: 'good', offer: 'good', rejected: 'bad', withdrawn: '', no_response: '',
  draft: 'warn', sent: 'good', failed: 'bad', cancelled: '', new: 'accent', shortlisted: 'good', dismissed: '',
  rejection: 'bad', positive: 'good', info_request: 'accent', auto_reply: '', other: '',
  verifying: 'accent', queued: 'accent', preparing_resume: 'accent', opening_application: 'accent', filling_form: 'accent', submitting: 'accent',
  submitted: 'good', dry_run_complete: 'good', manual_review: 'warn', submission_unknown: 'bad', skipped: ''
}
const pill = (s) => `<span class="pill ${STATUS_PILL[s] ?? ''}">${esc(label(s))}</span>`
const APP_STATUSES = ['pending_approval', 'approved', 'applied', 'interview', 'offer', 'rejected', 'withdrawn', 'no_response']
const ROLE_LABELS = { sde: 'Software Engineer / SDE', frontend: 'Frontend', backend: 'Backend', fullstack: 'Full Stack' }

async function api(path, opts = {}) {
  const init = { ...opts }
  if (opts.body && !(opts.body instanceof FormData)) {
    init.headers = { 'content-type': 'application/json' }
    init.body = JSON.stringify(opts.body)
  }
  const res = await fetch(path, init)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`)
  return data
}

let toastTimer
function toast(msg, err = false) {
  const t = $('#toast')
  t.textContent = msg
  t.className = `toast${err ? ' err' : ''}`
  t.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => (t.hidden = true), err ? 7000 : 3500)
}

// ---------------------------------------------------------------------------
// Shell

let overview = null
let drawer = null // { type: 'job' | 'app', id }

async function refreshTop() {
  overview = await api('/api/overview')
  const paused = overview.settings.paused
  const btn = $('#pause')
  btn.textContent = paused ? '▶ Resume automation' : '⏸ Pause automation'
  btn.className = `pause${paused ? ' paused' : ''}`
  const badge = $('#approvals-badge')
  badge.hidden = !overview.counts.approvals
  badge.textContent = overview.counts.approvals
  const banner = $('#banner')
  const notes = []
  if (paused) notes.push('Automation is paused: nothing is searched, generated, sent or submitted until you resume.')
  else if (overview.autoApply.live) notes.push(`Auto-apply is running: applications with an initial verified ATS match of at least ${overview.autoApply.threshold}% and every mandatory qualification met are submitted for you (up to ${overview.autoApply.dailyLimit} a day). Pause stops everything.`)
  if (!overview.resume) notes.push('Upload your resume to get started (Overview tab).')
  else if (!overview.config.ai) notes.push('Add OPENAI_API_KEY to .env for ATS analysis, tailored resumes and personalised emails.')
  banner.hidden = notes.length === 0
  banner.textContent = notes.join(' ')
}

const VIEWS = {}
async function route() {
  const tab = location.hash.slice(1) || 'overview'
  document.querySelectorAll('#tabs a').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab))
  try {
    await refreshTop()
    await (VIEWS[tab] ?? VIEWS.overview)()
  } catch (err) {
    $('#view').innerHTML = `<div class="card">${esc(err.message)}</div>`
  }
}
async function rerender() {
  await route()
  if (drawer) await openDrawer(drawer.type, drawer.id)
}

/** Runs an action from a button: disables it, shows progress, reports errors. */
async function run(btn, fn, done) {
  const original = btn?.innerHTML
  if (btn) {
    btn.disabled = true
    btn.innerHTML = `<span class="spin"></span> ${original}`
  }
  try {
    const out = await fn()
    if (done) toast(typeof done === 'function' ? done(out) : done)
    await rerender()
  } catch (err) {
    toast(err.message, true)
    if (btn) {
      btn.disabled = false
      btn.innerHTML = original
    }
  }
}

// ---------------------------------------------------------------------------
// Overview

function resumeCard() {
  const r = overview.resume
  const upload = `<label class="btn ${r ? '' : 'primary'}">${r ? 'Replace resume' : 'Upload resume (PDF, DOCX or TXT)'}<input type="file" id="resume-file" accept=".pdf,.docx,.txt" hidden></label>`
  if (!r) return `<div class="card"><h2>Start with your resume</h2><p class="muted">It is used to find matching jobs, measure ATS fit, and build tailored resumes. Facts are never invented: tailored versions only reword and reorder what your resume already says.</p>${upload}</div>`
  return `<div class="card"><div class="row spread"><h2>${esc(r.profile.name || r.fileName)}</h2>${upload}</div>
    <p class="muted small">${esc(r.fileName)} · ${r.profile.yearsExperience ?? '?'} years · uploaded ${fmt(r.uploadedAt)} ·
      ${r.tailoringReady ? '<span class="pill good">ready for tailoring</span>' : `<span class="pill warn">tailoring unavailable${r.masterError ? `: ${esc(r.masterError)}` : ' (needs OPENAI_API_KEY)'}</span>`}</p>
    ${r.hasFile ? '' : '<div class="warnbox">Upload your resume again once (Replace resume) so the file can be attached to application forms.</div>'}
    <div class="chips">${r.profile.skills.map((s) => `<span class="chip">${esc(s)}</span>`).join('')}</div></div>`
}

VIEWS.overview = async () => {
  const c = overview.counts
  const a = c.applications
  const submitted = ['applied', 'interview', 'offer', 'rejected', 'no_response'].reduce((n, s) => n + (a[s] ?? 0), 0)
  const jobsTotal = Object.values(c.jobs).reduce((n, v) => n + v, 0)
  const e = overview.engine
  const cfg = overview.config
  const check = (ok, name, what) => `<li>${ok ? '✅' : '⬜'} <b>${name}</b> <span class="muted">— ${what}</span></li>`
  $('#view').innerHTML = `
    ${autoApplyCard()}
    ${resumeCard()}
    <div class="grid">
      ${[
        [jobsTotal, 'Jobs found'], [c.jobs.new ?? 0, 'New, not reviewed'], [c.resumes, 'Tailored resumes'], [submitted, 'Applications submitted'],
        [a.interview ?? 0, 'Interviews'], [c.companies, 'Career pages watched'], [c.emails.sent ?? 0, 'Emails sent'], [Object.values(c.replies).reduce((n, v) => n + v, 0), 'Recruiter replies'], [c.approvals, 'Waiting for your approval']
      ].map(([n, l]) => `<div class="stat"><div class="n">${n}</div><div class="l">${l}</div></div>`).join('')}
    </div>
    <div class="cols">
      <div>
        <div class="card"><h2>Automation</h2>
          <p class="small muted">Last search: ${fmt(e.lastDiscoveryAt)} · Next: ${e.nextDiscoveryAt ? fmt(Math.max(e.nextDiscoveryAt, Date.now())) : 'off'}
            ${e.running ? ` · <span class="spin"></span> ${esc(e.running)}` : ''}${e.lastError ? `<br><span style="color:var(--bad)">${esc(e.lastError)}</span>` : ''}</p>
          <div class="row">
            <button class="btn primary" data-action="discover">Search for jobs now</button>
            <button class="btn" data-action="tick">Run automation now</button>
            <button class="btn" data-action="check-replies">Check replies</button>
          </div>
          <h3>Application pipeline</h3>
          <div class="chips">${APP_STATUSES.map((s) => `${pill(s)} <b>${a[s] ?? 0}</b>`).join('&nbsp;&nbsp;')}</div>
        </div>
        <div class="card"><h2>Connections</h2><ul class="feed">
          ${check(cfg.ai, cfg.aiLabel ? `AI: ${esc(cfg.aiLabel)}` : 'AI (OPENAI_API_KEY)', 'ATS analysis, tailored resumes, personalised emails, reply reading')}
          ${check(cfg.mail, 'Email (SMTP_USER / SMTP_PASS)', 'send outreach and follow-ups, detect replies')}
          ${check(cfg.prospeo, 'Prospeo (PROSPEO_API_KEY)', 'find verified recruiter emails')}
          ${check(cfg.hunter, 'Hunter.io (HUNTER_API_KEY)', 'find published recruiter emails')}
          ${check(cfg.jsearch, 'JSearch (JSEARCH_API_KEY)', 'LinkedIn, Naukri, Indeed, Glassdoor listings')}
          ${check(cfg.adzuna, 'Adzuna (ADZUNA_APP_ID / KEY)', 'Adzuna India listings')}
        </ul><p class="small muted">Add keys to <code>.env</code> and restart. See README.</p></div>
      </div>
      <div class="card"><h2>Activity</h2>${feed(overview.activity)}</div>
    </div>`
  bindResumeUpload()
}

function autoApplyCard() {
  const x = overview.autoApply
  const STATE = { running: ['good', 'Running'], paused: ['warn', 'Paused'], off: ['', 'Off'], dry_run: ['accent', 'Dry run'], error: ['bad', 'Error'] }
  const [cls, text] = STATE[x.state]
  return `<div class="card"><div class="row spread"><h2 style="margin:0">Auto-apply <span class="pill ${cls}" style="font-size:13px">${text}</span></h2>
      <div class="row">${x.state === 'paused' ? '<button class="btn good" data-action="resume">▶ Resume automation</button>' : ''}<a class="btn" href="#auto-apply">Details</a></div></div>
    ${x.blockers.length ? `<div class="warnbox"><b>${x.state === 'running' ? 'Nothing can be submitted until you fix:' : 'Before it can submit:'}</b><ul>${x.blockers.map((b) => `<li>${esc(b)}</li>`).join('')}</ul></div>` : ''}
    ${x.state === 'error' ? `<div class="warnbox">Last error: ${esc(x.lastError)}</div>` : ''}
    <div class="grid" style="margin:12px 0 0">
      ${[[`≥ ${x.threshold}`, 'Initial ATS needed'], [`${x.usedToday} / ${x.dailyLimit}`, 'Applications today'], [x.discovered24h, 'Jobs found in 24 h'], [x.qualifying, 'Qualifying applications'],
        [x.submitted, 'Submitted successfully'], [x.manualReview, 'Need manual review'], [x.queue, 'Queued'], [x.unknown, 'Uncertain (check these)'], [x.failed, 'Failed']]
        .map(([n, l]) => `<div class="stat"><div class="n">${n}</div><div class="l">${l}</div></div>`).join('')}
    </div></div>`
}

function feed(events) {
  if (!events.length) return '<p class="empty">Nothing yet.</p>'
  return `<ul class="feed">${events.map((ev) => `<li><span class="muted small">${fmt(ev.at)}</span> · ${esc(ev.detail)}</li>`).join('')}</ul>`
}

function bindResumeUpload() {
  const input = $('#resume-file')
  if (!input) return
  input.addEventListener('change', async () => {
    const file = input.files[0]
    if (!file) return
    const form = new FormData()
    form.append('resume', file)
    toast('Reading resume… (up to a minute with AI)')
    try {
      const r = await api('/api/resume', { method: 'POST', body: form })
      toast(r.tailoringReady ? 'Resume ready for tailoring.' : 'Resume saved. Tailoring needs OPENAI_API_KEY.')
      await rerender()
    } catch (err) {
      toast(err.message, true)
    }
  })
}

// ---------------------------------------------------------------------------
// Jobs

const jobFilter = { status: '', q: '', min: 0, auto: '' }
const AUTO_FILTERS = {
  above: ['ATS at or above threshold', (r) => r.auto.aboveThreshold],
  fresh: ['Posted within 24 h (verified)', (r) => r.auto.postedWithin24h],
  india: ['India eligible', (r) => r.auto.indiaEligible],
  eligible: ['Auto-apply eligible', (r) => r.auto.route === 'auto'],
  applied: ['Auto-applied', (r) => r.auto.status === 'submitted'],
  manual: ['Needs manual review', (r) => r.auto.route === 'manual_review' || r.auto.status === 'manual_review']
}

VIEWS.jobs = async () => {
  const list = await api(`/api/jobs${jobFilter.status ? `?status=${jobFilter.status}` : ''}`)
  const q = jobFilter.q.toLowerCase()
  const rows = list.filter((r) => r.job.score >= jobFilter.min && (!jobFilter.auto || AUTO_FILTERS[jobFilter.auto][1](r)) && (!q || `${r.job.title} ${r.job.company} ${r.job.location} ${r.job.matchedSkills.join(' ')}`.toLowerCase().includes(q)))
  $('#view').innerHTML = `
    <div class="row spread"><h1>Jobs</h1><div class="row"><a class="btn" href="/api/jobs.csv">Export CSV</a><button class="btn primary" data-action="discover">Search now</button></div></div>
    <div class="filters">
      <select id="f-status">${['', 'new', 'shortlisted', 'applied', 'dismissed'].map((s) => `<option value="${s}" ${s === jobFilter.status ? 'selected' : ''}>${s ? label(s) : 'All statuses'}</option>`).join('')}</select>
      <input type="text" id="f-q" placeholder="Search title, company, skill…" value="${esc(jobFilter.q)}">
      <select id="f-auto"><option value="">All jobs</option>${Object.entries(AUTO_FILTERS).map(([k, [l]]) => `<option value="${k}" ${k === jobFilter.auto ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <label class="c small">Min score <input type="number" id="f-min" min="0" max="100" value="${jobFilter.min}" style="width:70px"></label>
      <span class="muted small">${rows.length} of ${list.length}</span>
    </div>
    <div class="card" style="padding:4px 8px">${rows.length ? `<table><thead><tr><th>Match</th><th>Job</th><th>Location</th><th>Posted</th><th>ATS</th><th>Status</th></tr></thead><tbody>
      ${rows.map((r) => `<tr class="click" data-open-job="${esc(r.id)}">
        <td>${score(r.job.score)}</td>
        <td><b>${esc(r.job.title)}</b>${r.job.ai ? ` <span class="pill ${r.job.ai.verdict === 'apply' ? 'good' : r.job.ai.verdict === 'maybe' ? 'accent' : ''}">${esc(r.job.ai.verdict)}</span>` : ''}<br><span class="muted small">${esc(r.job.company)} · ${esc(r.job.source)}</span></td>
        <td class="small">${esc(r.job.location || '—')}${r.job.remote ? '<br><span class="pill">remote</span>' : ''}</td>
        <td class="small">${day(r.job.postedAt)}</td>
        <td>${r.analysis ? score(r.analysis.atsScore) : '<span class="muted small">—</span>'}${r.resumeId ? ' <span class="pill good" title="Tailored resume ready">CV</span>' : ''}</td>
        <td>${pill(r.status)}${r.auto.status ? `<br>${pill(r.auto.status)}` : r.auto.route === 'auto' ? '<br><span class="pill good">auto-apply eligible</span>' : ''}</td></tr>`).join('')}
    </tbody></table>` : `<p class="empty">${list.length ? 'No jobs match these filters.' : 'No jobs yet. Upload your resume and click Search now.'}</p>`}</div>`
  $('#f-status').onchange = (e) => { jobFilter.status = e.target.value; VIEWS.jobs() }
  $('#f-q').oninput = (e) => { jobFilter.q = e.target.value; clearTimeout(VIEWS.t); VIEWS.t = setTimeout(() => VIEWS.jobs().then(() => { const i = $('#f-q'); i.focus(); i.setSelectionRange(i.value.length, i.value.length) }), 250) }
  $('#f-min').onchange = (e) => { jobFilter.min = Number(e.target.value) || 0; VIEWS.jobs() }
  $('#f-auto').onchange = (e) => { jobFilter.auto = e.target.value; VIEWS.jobs() }
}

function renderResume(r) {
  const c = r.contact
  const list = (items) => (items.length ? `<ul>${items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>` : '')
  return `<div class="resume-preview">
    <b style="font-size:15px">${esc(c.name)}</b><br>${esc(r.headline)}<br><span class="muted">${esc([c.location, c.phone, c.email, ...c.links].filter(Boolean).join(' | '))}</span>
    ${r.summary ? `<h4>Summary</h4><p>${esc(r.summary)}</p>` : ''}
    <h4>Skills</h4>${r.skills.map((s) => `<div><b>${esc(s.category)}:</b> ${esc(s.items.join(', '))}</div>`).join('')}
    <h4>Experience</h4>${r.experience.map((e) => `<div><b>${esc(e.title)}</b> — ${esc(e.company)} | ${esc(e.start)} – ${esc(e.end)}</div>${list(e.bullets)}`).join('')}
    ${r.projects.length ? `<h4>Projects</h4>${r.projects.map((p) => `<div><b>${esc(p.name)}</b> | ${esc(p.tech)}</div>${list(p.bullets)}`).join('')}` : ''}
    <h4>Education</h4>${r.education.map((e) => `<div>${esc(e.degree)} — ${esc(e.institution)} ${esc(e.dates)} ${esc(e.details)}</div>`).join('')}
  </div>`
}

function tailoredSection(t) {
  if (!t) return ''
  return `<div class="box"><div class="row spread"><h3 style="margin:0">Tailored resume</h3>
      <div class="row"><a class="btn" href="/api/resumes/${t.id}/file?format=docx">DOCX</a>${t.files.pdf ? `<a class="btn" href="/api/resumes/${t.id}/file?format=pdf">PDF</a>` : ''}</div></div>
    <p>ATS match: ${score(t.atsBefore)} → ${score(t.atsAfter)} <span class="muted small">(original → tailored, target 80)</span></p>
    ${t.warnings.length ? `<div class="warnbox"><b>Checks</b><ul>${t.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>` : ''}
    ${t.changes.length ? `<details><summary class="small">What changed (${t.changes.length})</summary><ul class="small">${t.changes.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></details>` : ''}
    <details><summary class="small">Preview</summary>${renderResume(t.resume)}</details></div>`
}

function contactsSection(contacts, jobId, appId) {
  return `<div class="box"><div class="row spread"><h3 style="margin:0">Recruiter contacts</h3><button class="btn" data-action="find-contacts" data-id="${esc(jobId)}">Find contacts</button></div>
    ${contacts.length ? `<table><tbody>${contacts.map((c) => `<tr><td><b>${esc(c.name || c.email)}</b>${c.name ? `<br><span class="small">${esc(c.email)}</span>` : ''}</td>
      <td class="small">${esc(c.title || '')}<br><span class="muted">${esc(label(c.source))}${c.confidence ? ` · ${c.confidence}% confidence` : ''}</span></td>
      <td>${appId ? `<button class="btn" data-action="draft-outreach" data-id="${esc(appId)}" data-contact="${esc(c.id)}">Draft email</button>` : ''}</td></tr>`).join('')}</tbody></table>`
      : '<p class="muted small">None yet. "Find contacts" checks the job posting and, if configured, Prospeo or Hunter.io.</p>'}
    <form class="row" data-form="add-contact" data-id="${esc(jobId)}" style="margin-top:8px">
      <input type="email" name="email" placeholder="Add email manually" required style="flex:2">
      <input type="text" name="name" placeholder="Name (optional)" style="flex:1">
      <button class="btn">Add</button></form></div>`
}

async function jobDrawer(id) {
  const r = await api(`/api/jobs/${encodeURIComponent(id)}`)
  const j = r.job
  const a = r.analysis
  return `<h1>${esc(j.title)}</h1>
    <p class="muted">${esc(j.company)} · ${esc(j.location || 'Location not stated')}${j.remote ? ' · Remote' : ''} · posted ${day(j.postedAt)} · ${esc(j.source)}${j.salary ? ` · ${esc(j.salary)}` : ''}</p>
    <div class="row">${score(j.score)} ${pill(r.status)} ${j.ai ? `<span class="small">${esc(j.ai.reason)}</span>` : ''}</div>
    <div class="row" style="margin:14px 0">
      <a class="btn" href="${esc(safeUrl(j.url))}" target="_blank" rel="noopener noreferrer">Open posting ↗</a>
      <button class="btn" data-action="analyze" data-id="${esc(id)}">${a ? 'Re-analyze' : 'Analyze ATS match'}</button>
      <button class="btn" data-action="tailor" data-id="${esc(id)}" ${overview.resume?.tailoringReady ? '' : 'disabled title="Needs OPENAI_API_KEY"'}>${r.resumeId ? 'Re-tailor resume' : 'Tailor resume'}</button>
      ${r.application ? `<button class="btn" data-open-app="${esc(r.application.id)}">View application</button>` : `<button class="btn primary" data-action="create-app" data-id="${esc(id)}">Add to applications</button>`}
      ${r.status !== 'dismissed' ? `<button class="btn danger" data-action="job-status" data-id="${esc(id)}" data-status="dismissed">Dismiss</button>` : `<button class="btn" data-action="job-status" data-id="${esc(id)}" data-status="shortlisted">Restore</button>`}
    </div>
    ${a ? `<div class="box"><h3 style="margin-top:0">ATS analysis ${score(a.atsScore)} <span class="muted small">${a.ai ? 'by AI' : 'keyword match'} · ${fmt(a.analyzedAt)}</span></h3>
      <div class="chips">${a.keywords.map((k) => `<span class="chip ${k.inResume ? 'good' : 'bad'}" title="${esc(k.evidence || (k.inResume ? 'In resume' : 'Not on your resume'))}">${k.importance === 'required' ? '<b>' : ''}${esc(k.term)}${k.importance === 'required' ? '</b>' : ''}</span>`).join('')}</div>
      <p class="small muted">Green: on your resume. Red: missing. Bold: required.</p>
      ${a.suggestions.length ? `<h3>How to improve (honestly)</h3><ul>${a.suggestions.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>` : ''}</div>` : ''}
    ${eligibilitySection(r)}
    ${tailoredSection(r.resume)}
    ${contactsSection(r.contacts, id, r.application?.id)}
    <details class="box"><summary><b>Job description</b></summary><div class="small" style="white-space:pre-wrap;margin-top:8px">${esc(j.description)}</div></details>`
}

function eligibilitySection(r) {
  const e = r.eligibility
  const rec = r.autoApply
  const verdict = e.route === 'auto' ? '<span class="pill good">eligible</span>' : e.route === 'manual_review' ? '<span class="pill warn">apply by hand</span>' : '<span class="pill">not eligible</span>'
  return `<details class="box" ${rec || e.route === 'auto' ? 'open' : ''}><summary><b>Auto-apply</b> ${verdict} ${rec ? pill(rec.status) : ''}</summary>
    <ul class="checks">${e.checks.map((c) => `<li>${c.ok ? '✅' : c.manual ? '✋' : '❌'} ${esc(c.detail)}</li>`).join('')}</ul>
    ${rec?.reason ? `<div class="warnbox">${esc(rec.reason)}</div>` : ''}
    <div class="row">${autoApplyButtons(rec, r.id, e.route === 'auto')}</div></details>`
}

function autoApplyButtons(rec, jobId, eligible) {
  const id = esc(jobId)
  const out = []
  if (!rec || ['skipped', 'manual_review', 'failed', 'dry_run_complete', 'queued'].includes(rec.status)) {
    out.push(`<button class="btn" data-action="aa-dry" data-id="${id}" ${eligible ? '' : 'disabled title="Not eligible"'}>Dry run now</button>`)
  }
  if (rec?.status === 'dry_run_complete') out.push(`<button class="btn good" data-action="aa-live" data-id="${id}">Submit for real (live test)</button>`)
  if (rec?.status === 'submission_unknown') {
    out.push(`<button class="btn good" data-action="aa-resolve" data-id="${id}" data-submitted="1">It went through</button>`)
    out.push(`<button class="btn danger" data-action="aa-resolve" data-id="${id}" data-submitted="0">It did not</button>`)
  }
  return out.join('')
}

// ---------------------------------------------------------------------------
// Auto-apply

let aaFilter = ''
VIEWS['auto-apply'] = async () => {
  const { stats, records, platforms } = await api('/api/auto-apply')
  const s = overview.settings.autoApply
  const list = records.filter((r) => !aaFilter || r.status === aaFilter)
  const statuses = ['queued', 'dry_run_complete', 'submitted', 'manual_review', 'submission_unknown', 'failed', 'skipped']
  $('#view').innerHTML = `<h1>Auto-apply</h1>
    <p class="muted">Jobs with an initial verified ATS match of at least ${s.minAtsScore}%, every mandatory qualification met, and a tailored resume that passes the factual check are ${stats.live ? 'submitted' : 'checked (dry run)'} automatically. Today: ${stats.usedToday} of ${stats.dailyLimit} submissions used (India time).
      ${stats.enabled ? '' : '<b>Auto-apply is off</b> — turn it on in <a href="#settings">Settings</a>.'} ATS scores are estimates, not a promise that a recruiter will reply.</p>
    <div class="filters"><select id="f-aa">${['', ...statuses].map((x) => `<option value="${x}" ${x === aaFilter ? 'selected' : ''}>${x ? label(x) : 'All'}</option>`).join('')}</select>
      <button class="btn" data-action="tick">Run automation now</button></div>
    <div class="card" style="padding:4px 8px">${list.length ? `<table><thead><tr><th>Job</th><th>Original ATS</th><th>Tailored ATS</th><th>Resume</th><th>Status</th><th>Details</th><th>Updated</th><th></th></tr></thead><tbody>
      ${list.map((r) => `<tr><td class="click" data-open-job="${esc(r.jobId)}"><b>${esc(r.title)}</b><br><span class="muted small">${esc(r.company)}</span></td>
        <td>${pct(r.atsScore)}</td><td>${pct(r.tailoredAtsScore)} ${gain(r.atsScore, r.tailoredAtsScore)}</td>
        <td class="small">${r.resume?.resumeId ? `<a href="/api/resumes/${esc(r.resume.resumeId)}/file?format=pdf">PDF</a> · <a href="/api/resumes/${esc(r.resume.resumeId)}/file?format=docx">DOCX</a>` : '<span class="muted">—</span>'}</td>
        <td>${pill(r.status)}${r.dryRun === true && r.status !== 'dry_run_complete' ? '<br><span class="small muted">dry run</span>' : ''}</td>
        <td class="small">${esc(r.reason || r.history[r.history.length - 1]?.detail || '')}${r.confirmation ? `<br><span class="muted">Confirmation: ${esc(r.confirmation)}</span>` : ''}
          ${['manual_review', 'failed'].includes(r.status) ? `<br><span class="muted">${r.issue === 'temporary' ? (r.retryAt ? `Automation problem: rechecked and retried after ${fmt(r.retryAt)}` : 'Automation problem: automatic retries used up') : r.issue === 'needs_you' ? 'Needs you: apply by hand' : r.issue === 'ineligible' ? 'Not eligible' : ''}</span>` : ''}
          ${r.applicationId && r.proofId ? `<br><a href="/api/applications/${esc(r.applicationId)}/attachments/${esc(r.proofId)}" target="_blank" rel="noopener">📎 Confirmation screenshot</a>` : ''}
          ${r.applicationId ? `<br><a href="#" data-open-app="${esc(r.applicationId)}">Application</a>` : ''}</td>
        <td class="small">${fmt(r.updatedAt)}</td><td><div class="row">${autoApplyButtons(r, r.jobId, r.eligibility.route === 'auto')}</div></td></tr>`).join('')}
    </tbody></table>` : '<p class="empty">Nothing yet. Jobs appear here after they are analyzed (needs OPENAI_API_KEY) while auto-apply is on, or when you click "Dry run now" on a job.</p>'}</div>
    <div class="card"><h2>Where applications can be submitted</h2>
      <p><b>Automatic:</b> ${platforms.supported.map(esc).join(', ')} <span class="muted small">(and LinkedIn or board listings that link to them)</span></p>
      <p style="margin-bottom:4px"><b>Manual only:</b></p><ul class="small">${Object.entries(platforms.manualOnly).map(([k, v]) => `<li><b>${esc(k)}</b>: ${esc(v)}</li>`).join('')}</ul></div>`
  $('#f-aa').onchange = (e) => { aaFilter = e.target.value; VIEWS['auto-apply']() }
}

// ---------------------------------------------------------------------------
// Approvals

VIEWS.approvals = async () => {
  const { applications, emails } = await api('/api/approvals')
  $('#view').innerHTML = `<h1>Approvals</h1><p class="muted">Nothing is submitted or sent without your approval (unless you set it to automatic in Settings).</p>
    <h2>Applications (${applications.length})</h2>
    ${applications.length ? applications.map((a) => `<div class="card"><div class="row spread">
        <div><b>${esc(a.job?.title)}</b> — ${esc(a.job?.company)}<br><span class="muted small">${esc(a.job?.location)} · match ${a.job?.score ?? '—'}${a.resume ? ` · ATS ${a.resume.atsBefore} → ${a.resume.atsAfter}` : ' · no tailored resume yet'}</span></div>
        <div class="row">
          <button class="btn" data-open-app="${esc(a.id)}">Review</button>
          <button class="btn danger" data-action="app-status" data-id="${esc(a.id)}" data-status="withdrawn">Skip</button>
          <button class="btn good" data-action="approve-app" data-id="${esc(a.id)}">Approve</button>
        </div></div>
        ${a.resume?.warnings?.length ? `<div class="warnbox">${a.resume.warnings.map(esc).join('<br>')}</div>` : ''}</div>`).join('') : '<p class="empty">No applications waiting.</p>'}
    <h2>Emails (${emails.length})</h2>
    ${emails.length ? emails.map((e) => emailEditor(e)).join('') : '<p class="empty">No emails waiting.</p>'}`
}

function emailEditor(e) {
  return `<form class="card" data-form="email" data-id="${esc(e.id)}">
    <div class="row spread"><div><b>${e.kind === 'outreach' ? 'Outreach' : `Follow-up #${e.followupNumber}`}</b> to ${esc(e.contact?.name ? `${e.contact.name} <${e.contact.email}>` : e.contact?.email)}
      <span class="muted small"> · ${esc(e.job?.title)} at ${esc(e.job?.company)}</span></div>${pill(e.status)}</div>
    ${e.kind === 'outreach' ? (e.attachment ? `<p class="small" style="margin:6px 0 0">📎 Attached: <b>${esc(e.attachment)}</b></p>` : '<div class="warnbox">No resume to attach. Upload your resume again on Overview before sending.</div>') : ''}
    <label class="f" style="margin-top:8px">Subject<input type="text" name="subject" value="${esc(e.subject)}"></label>
    <label class="f">Message<textarea name="body">${esc(e.body)}</textarea></label>
    ${e.error ? `<div class="warnbox">${esc(e.error)}</div>` : ''}
    <div class="row"><button class="btn" name="save">Save</button><button class="btn good" name="approve">Approve (sends in queue)</button><button class="btn primary" name="send">Send now</button><button class="btn danger" name="cancel" type="button" data-action="cancel-email" data-id="${esc(e.id)}">Discard</button></div>
  </form>`
}

// ---------------------------------------------------------------------------
// Applications

let appFilter = ''
VIEWS.applications = async () => {
  const list = (await api('/api/applications')).filter((a) => !appFilter || a.status === appFilter)
  $('#view').innerHTML = `<h1>Applications</h1>
    <div class="filters"><select id="f-app">${['', ...APP_STATUSES].map((s) => `<option value="${s}" ${s === appFilter ? 'selected' : ''}>${s ? label(s) : 'All statuses'}</option>`).join('')}</select></div>
    <div class="card" style="padding:4px 8px">${list.length ? `<table><thead><tr><th>Job</th><th>Status</th><th>How</th><th>Applied</th><th>ATS</th><th>Resume</th><th>Proof</th><th>Emails</th><th>Replies</th></tr></thead><tbody>
      ${list.map((a) => `<tr class="click" data-open-app="${esc(a.id)}"><td><b>${esc(a.title)}</b><br><span class="muted small">${esc(a.company)} · ${esc(a.source ?? '')}</span></td>
        <td>${pill(a.status)}${a.auto && a.auto.status !== 'submitted' ? `<br>${pill(a.auto.status)}` : ''}${a.auto?.reason && ['manual_review', 'submission_unknown', 'failed'].includes(a.auto.status) ? `<br><span class="small muted">${esc(a.auto.reason.slice(0, 120))}</span>` : ''}</td>
        <td class="small">${a.auto?.status === 'submitted' && a.auto.dryRun === false ? '<span class="pill good">auto-applied</span>' : a.status === 'applied' ? 'by you' : '—'}</td>
        <td class="small">${a.auto?.submittedAt && a.auto.status === 'submitted' ? fmt(a.auto.submittedAt) : day(a.appliedAt)}</td><td>${a.auto ? `${pct(a.auto.atsScore)} → ${pct(a.auto.tailoredAtsScore)}` : score(a.ats)}</td>
        <td class="small">${esc(a.auto?.resume ?? a.resumeUsed)}</td><td>${a.proofs ? `📎 ${a.proofs}` : '<span class="muted">—</span>'}</td><td>${a.emailsSent}</td><td>${a.replies}</td></tr>`).join('')}
    </tbody></table>` : '<p class="empty">No applications yet. Open a job and click "Add to applications".</p>'}</div>`
  $('#f-app').onchange = (e) => { appFilter = e.target.value; VIEWS.applications() }
}

function proofSection(a) {
  const items = a.attachments ?? []
  const src = (p) => `/api/applications/${encodeURIComponent(a.id)}/attachments/${encodeURIComponent(p.id)}`
  return `<div class="box"><div class="row spread"><h3 style="margin:0">Proof of application (${items.length})</h3>
      <label class="btn">Add screenshot or PDF<input type="file" accept="image/png,image/jpeg,image/webp,image/gif,application/pdf" data-upload-proof="${esc(a.id)}" hidden></label></div>
    ${items.length ? `<div class="proofs">${items.map((p) => `<div class="proof">
        <a href="${src(p)}" target="_blank" rel="noopener">${p.mime.startsWith('image/') ? `<img src="${src(p)}" alt="${esc(p.name)}">` : `<span class="doc">📄 ${esc(p.name)}</span>`}</a>
        <div class="row spread small" style="margin-top:4px"><span class="muted">${p.kind === 'confirmation' ? 'Captured automatically' : 'Uploaded'} · ${fmt(p.addedAt)}</span>
        <button class="btn danger" data-action="delete-proof" data-id="${esc(a.id)}" data-att="${esc(p.id)}">Delete</button></div></div>`).join('')}</div>`
      : '<p class="muted small">When you submit through "Open form &amp; autofill", a screenshot of the confirmation page is saved here automatically. For other applications (e.g. LinkedIn Easy Apply), add your own screenshot.</p>'}
  </div>`
}

/** Refreshes the open application while its tailored resume is being made. */
let tailoringPoll = null
function pollTailoring(appId) {
  clearTimeout(tailoringPoll)
  tailoringPoll = setTimeout(() => {
    if (drawer?.type === 'app' && drawer.id === appId) openDrawer('app', appId)
  }, 4000)
}

function tailoringCard(t, j) {
  const r = t.resume
  const head = `<h3 style="margin:0">Tailored resume — ${esc(j.title)}, ${esc(j.company)}</h3>`
  const regen = (labelText) => `<button class="btn" data-action="regenerate" data-id="${esc(t.jobId)}">${labelText}</button>`
  if (t.state === 'generating') {
    return `<div class="box">${head}<p><span class="spin"></span> Preparing a resume for this job from your original (started ${fmt(t.startedAt)}). This usually takes under a minute.</p>
      <p class="small muted">It is checked against your original resume before it can be used; nothing is invented.</p></div>`
  }
  if (t.state === 'unavailable') return `<div class="box">${head}<div class="warnbox">${esc(t.error)}</div></div>`
  if (t.state === 'failed') {
    return `<div class="box">${head}<div class="warnbox"><b>Could not prepare a verified tailored resume.</b><br>${esc(t.error)}</div>
      <div class="row">${regen('Try again')}</div>
      <p class="small muted">"Open form &amp; autofill" will ask before using your original resume instead.</p></div>`
  }
  if (t.state === 'none' || !r) return `<div class="box">${head}<p class="muted">Not prepared yet.</p><div class="row">${regen('Prepare tailored resume')}</div></div>`
  const outdated = t.state === 'outdated'
  const diff = r.atsAfter - r.atsBefore
  return `<div class="box"><div class="row spread">${head}${outdated ? '<span class="pill warn">outdated</span>' : '<span class="pill good">✓ Verified</span>'}</div>
    ${outdated ? '<div class="warnbox">Your resume changed after this version was made. A new one is prepared when you open the application or autofill.</div>' : ''}
    <div class="row" style="margin:10px 0">
      <span>Original ATS: ${score(r.atsBefore)}</span><span>Tailored ATS: ${score(r.atsAfter)}</span>
      <span>Improvement: <b style="color:${diff > 0 ? 'var(--good)' : 'inherit'}">${diff >= 0 ? '+' : ''}${diff} point${Math.abs(diff) === 1 ? '' : 's'}</b></span>
      <span class="small muted">Generated ${fmt(r.createdAt)}</span>
    </div>
    <div class="row">
      ${r.files.pdf ? `<a class="btn" href="/api/resumes/${esc(r.id)}/file?format=pdf">Download PDF</a>` : ''}
      <a class="btn" href="/api/resumes/${esc(r.id)}/file?format=docx">Download DOCX</a>
      ${regen('Regenerate')}
    </div>
    ${r.warnings.length ? `<details><summary class="small">Checks (${r.warnings.length})</summary><ul class="small">${r.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></details>` : ''}
    ${r.changes.length ? `<details><summary class="small">What changed (${r.changes.length})</summary><ul class="small">${r.changes.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></details>` : ''}
    <details><summary class="small">Preview</summary>${renderResume(r.resume)}</details></div>`
}

async function appDrawer(id) {
  const a = await api(`/api/applications/${encodeURIComponent(id)}`)
  const j = a.job ?? {}
  // Opening an application starts its tailored resume in the background when needed.
  const t = await api(`/api/jobs/${encodeURIComponent(a.jobId)}/tailoring`, { method: 'POST', body: {} }).catch(() => a.tailoring)
  if (t.state === 'generating') pollTailoring(id)
  return `<h1>${esc(j.title)}</h1><p class="muted">${esc(j.company)} · ${esc(j.location)} · created ${fmt(a.createdAt)}${a.appliedAt ? ` · applied ${fmt(a.appliedAt)}` : ''}</p>
    <div class="row" style="margin:12px 0">
      ${a.status === 'pending_approval' ? `<button class="btn good" data-action="approve-app" data-id="${esc(id)}">Approve</button>` : ''}
      <button class="btn primary" data-action="autofill" data-id="${esc(id)}" ${a.status === 'pending_approval' ? 'disabled title="Approve first"' : ''}>Open form &amp; autofill</button>
      ${a.status !== 'applied' ? `<button class="btn" data-action="app-status" data-id="${esc(id)}" data-status="applied">Mark applied</button>` : ''}
      <button class="btn" data-open-job="${esc(a.jobId)}">Job details</button>
      <a class="btn" href="${esc(safeUrl(j.url))}" target="_blank" rel="noopener noreferrer">Posting ↗</a>
    </div>
    <p class="small muted">Autofill opens the form in Chrome, fills your details and attaches your tailored resume as "${esc(overview.settings.applicant.firstName)} ${esc(overview.settings.applicant.lastName)}.pdf" (it waits if the resume is still being prepared). Answer the custom questions and press Submit yourself; the application is marked applied when the confirmation page appears.</p>
    <form class="box" data-form="app" data-id="${esc(id)}"><div class="form">
      <label class="f">Status<select name="status">${APP_STATUSES.map((s) => `<option value="${s}" ${s === a.status ? 'selected' : ''}>${label(s)}</option>`).join('')}</select></label></div>
      <label class="f">Notes<textarea name="notes" style="min-height:70px">${esc(a.notes)}</textarea></label>
      <button class="btn">Save</button></form>
    ${proofSection(a)}
    ${tailoringCard(t, j)}
    ${contactsSection(a.contacts, a.jobId, id)}
    <div class="box"><h3 style="margin-top:0">Emails</h3>${a.emails.length ? a.emails.map((e) => `<div style="margin-bottom:12px">
        <div class="row spread"><span><b>${e.kind === 'outreach' ? 'Outreach' : `Follow-up #${e.followupNumber}`}</b> · ${esc(e.subject)}</span>
        <span>${pill(e.status)} <span class="small muted">${fmt(e.sentAt ?? e.createdAt)}</span></span></div>
        <div class="mail">${esc(e.body)}</div>${e.attachment ? `<p class="small muted" style="margin:2px 0">📎 ${esc(e.attachment)}</p>` : ''}${e.error ? `<div class="warnbox">${esc(e.error)}</div>` : ''}
        ${['draft', 'failed'].includes(e.status) ? `<div class="row"><a class="btn" href="#approvals">Edit in Approvals</a><button class="btn good" data-action="approve-email" data-id="${esc(e.id)}">Approve</button></div>` : ''}
      </div>`).join('') : '<p class="muted small">None. Pick a contact above and click "Draft email".</p>'}</div>
    <div class="box"><h3 style="margin-top:0">Replies</h3>${a.replies.length ? a.replies.map((r) => `<div style="margin-bottom:10px">${pill(r.category)} <b>${esc(r.subject)}</b> <span class="small muted">from ${esc(r.from)} · ${fmt(r.receivedAt)}</span><div class="mail">${esc(r.snippet)}</div></div>`).join('') : '<p class="muted small">No replies yet.</p>'}</div>
    <div class="box"><h3 style="margin-top:0">History</h3>${feed(a.events)}</div>`
}

// ---------------------------------------------------------------------------
// Emails, resumes

let emailFilter = ''
VIEWS.emails = async () => {
  const list = (await api('/api/emails')).filter((e) => !emailFilter || e.status === emailFilter)
  $('#view').innerHTML = `<h1>Emails</h1>
    <div class="filters"><select id="f-email">${['', 'draft', 'approved', 'sent', 'failed', 'cancelled'].map((s) => `<option value="${s}" ${s === emailFilter ? 'selected' : ''}>${s ? label(s) : 'All'}</option>`).join('')}</select>
      <button class="btn" data-action="check-replies">Check replies</button></div>
    <div class="card" style="padding:4px 8px">${list.length ? `<table><thead><tr><th>Status</th><th>Type</th><th>To</th><th>Subject</th><th>Job</th><th>Date</th></tr></thead><tbody>
      ${list.map((e) => `<tr class="click" data-open-app="${esc(e.applicationId)}"><td>${pill(e.status)}</td><td class="small">${e.kind === 'outreach' ? 'Outreach' : `Follow-up #${e.followupNumber}`}</td>
        <td class="small">${esc(e.contact?.email)}</td><td>${esc(e.subject)}</td><td class="small">${esc(e.title)}<br><span class="muted">${esc(e.company)}</span></td><td class="small">${fmt(e.sentAt ?? e.createdAt)}</td></tr>`).join('')}
    </tbody></table>` : '<p class="empty">No emails yet.</p>'}</div>`
  $('#f-email').onchange = (e) => { emailFilter = e.target.value; VIEWS.emails() }
}

VIEWS.resumes = async () => {
  const list = await api('/api/resumes')
  $('#view').innerHTML = `<h1>Tailored resumes</h1>
    <div class="card" style="padding:4px 8px">${list.length ? `<table><thead><tr><th>Job</th><th>Created</th><th>ATS</th><th>Checks</th><th>Files</th></tr></thead><tbody>
      ${list.map((r) => `<tr><td class="click" data-open-job="${esc(r.jobId)}"><b>${esc(r.title)}</b><br><span class="muted small">${esc(r.company)}</span></td><td class="small">${fmt(r.createdAt)}</td>
        <td>${score(r.atsBefore)} → ${score(r.atsAfter)}</td><td>${r.warnings ? `<span class="pill warn">${r.warnings} note(s)</span>` : '<span class="pill good">clean</span>'}</td>
        <td><a class="btn" href="/api/resumes/${r.id}/file?format=docx">DOCX</a> <a class="btn" href="/api/resumes/${r.id}/file?format=pdf">PDF</a></td></tr>`).join('')}
    </tbody></table>` : '<p class="empty">No tailored resumes yet. Open a job and click "Tailor resume".</p>'}</div>`
}

// ---------------------------------------------------------------------------
// Settings

VIEWS.settings = async () => {
  const [s, companies] = await Promise.all([api('/api/settings'), api('/api/companies')])
  const extra = companies.filter((c) => c.origin !== 'built-in')
  const field = (name, lbl, value, type = 'text', attrs = '') => `<label class="f">${lbl}<input type="${type}" name="${name}" value="${esc(value)}" ${attrs}></label>`
  const select = (name, lbl, value, options) => `<label class="f">${lbl}<select name="${name}">${options.map(([v, t]) => `<option value="${v}" ${String(v) === String(value) ? 'selected' : ''}>${t}</option>`).join('')}</select></label>`
  const approval = [['approve', 'Wait for my approval'], ['auto', 'Send automatically']]
  const aa = s.autoApply
  $('#view').innerHTML = `<h1>Settings</h1>
  <form data-form="settings">
    <div class="card"><h2>Auto-apply</h2>
      <label class="switch ${aa.enabled ? 'on' : ''}"><input type="checkbox" name="autoApply.enabled" ${aa.enabled ? 'checked' : ''}>
        <span><b>Auto-apply ${aa.enabled ? 'ON' : 'OFF'}</b><br><span class="small muted">Applies to jobs that meet every rule below without asking you first, always with a verified tailored resume. Recruiter emails keep their own approval setting.</span></span></label>
      <label class="switch ${aa.dryRun ? '' : 'on'}"><input type="checkbox" name="autoApply.dryRun" ${aa.dryRun ? 'checked' : ''}>
        <span><b>Dry run ${aa.dryRun ? 'ON: nothing is submitted' : 'OFF: eligible applications are submitted'}</b><br><span class="small muted">In a dry run the app fills and checks each form but never presses Submit.</span></span></label>
      <div class="form">
        ${field('autoApply.minAtsScore', 'Initial ATS score at least', aa.minAtsScore, 'number', 'min="40" max="100"')}
        ${field('autoApply.maxApplicationsPerDay', 'Max applications per day (≤ 20)', aa.maxApplicationsPerDay, 'number', 'min="0" max="20"')}
        ${field('autoApply.maxApplicationsPerCompanyPerDay', 'Max per company per day', aa.maxApplicationsPerCompanyPerDay, 'number', 'min="1" max="5"')}
        ${select('autoApply.jobMaxAgeHours', 'Posted within', aa.jobMaxAgeHours, [[6, '6 hours'], [12, '12 hours'], [24, '24 hours']])}
        ${field('autoApply.activeHours.start', 'Submit from (hour, India time)', aa.activeHours.start, 'number', 'min="0" max="23"')}
        ${field('autoApply.activeHours.end', 'until (same = any time)', aa.activeHours.end, 'number', 'min="0" max="24"')}
      </div>
      <h3>Location: India and India-eligible remote</h3>
      <div class="row">
        ${[['allowIndiaOnsite', 'India onsite'], ['allowIndiaHybrid', 'India hybrid'], ['allowIndiaRemote', 'Remote in / open to India'], ['allowWorldwideRemoteOpenToIndia', 'Worldwide remote (India not excluded)']]
          .map(([k, l]) => `<label class="c"><input type="checkbox" name="autoApply.${k}" ${aa[k] ? 'checked' : ''}> ${l}</label>`).join('')}
      </div>
      <p class="small muted">A plain "Remote" with no region is never assumed to include India; those go to manual review.</p>
      <h3>Supported platforms</h3>
      <div class="row">${Object.keys(aa.platforms).map((p) => `<label class="c"><input type="checkbox" name="platform" value="${esc(p)}" ${aa.platforms[p] ? 'checked' : ''}> ${esc(p)}</label>`).join('')}
        <span class="small muted">Workable, SmartRecruiters, Recruitee, LinkedIn, Naukri and others: manual only (see the Auto-apply tab).</span></div>
      <h3>Submission</h3>
      <div class="row">
        <label class="c"><input type="checkbox" name="autoApply.applicantDetailsApproved" ${aa.applicantDetailsApproved ? 'checked' : ''}> Also fill my notice period, CTC and current company (from Application details) without asking</label>
        <label class="c"><input type="checkbox" name="autoApply.requireApplicationApproval" ${aa.requireApplicationApproval ? 'checked' : ''}> Still ask me to approve each application</label>
        <label class="c"><input type="checkbox" name="autoApply.captureSubmissionProof" ${aa.captureSubmissionProof ? 'checked' : ''}> Save a screenshot of the confirmation page</label>
      </div>
      <label class="f" style="margin-top:10px">Never auto-apply to these companies (one per line)<textarea name="autoApply.excludedCompanies" style="min-height:60px">${esc(aa.excludedCompanies.join('\n'))}</textarea></label>
      <label class="f">Answers you approve for custom questions (one per line: <code>phrase in the question = your answer</code>; for dropdowns and Yes/No questions the answer must match an option exactly)
        <textarea name="autoApply.answers" style="min-height:80px" placeholder="country = India&#10;require visa sponsorship = No&#10;how did you hear about us = Company career page">${esc(aa.answers.map((a) => `${a.question} = ${a.answer}`).join('\n'))}</textarea></label>
      <p class="small muted">Roles come from <b>Job search</b> below; name, email, phone, location and profile links from <b>Application details</b>. Any required question without an approved answer sends the job to manual review instead of guessing.</p>
      <div class="locked">Always on: verified ATS score · verified resume · mandatory qualifications · confirmed submission only · stop at CAPTCHA, bot checks, sign-in or verification codes · no guessed answers · duplicate prevention · Pause stops everything · never retries an uncertain submission.</div>
    </div>
    <div class="card"><h2>Job search</h2>
      <label class="c"><input type="checkbox" name="search.enabled" ${s.search.enabled ? 'checked' : ''}> Search automatically</label>
      <div class="form" style="margin-top:10px">
        ${field('search.intervalHours', 'Every (hours)', s.search.intervalHours, 'number', 'min="1" max="168"')}
        ${select('search.hours', 'Posted within', s.search.hours, [[6, '6 hours'], [12, '12 hours'], [24, '24 hours'], [72, '3 days'], [168, '7 days']])}
        ${select('search.location', 'Location', s.search.location, [['india+remote', 'India + remote (open to India)'], ['india', 'India only'], ['remote', 'Remote only'], ['anywhere', 'Anywhere']])}
      </div>
      <div class="row">${Object.entries(ROLE_LABELS).map(([k, v]) => `<label class="c"><input type="checkbox" name="role" value="${k}" ${s.search.roles.includes(k) ? 'checked' : ''}> ${v}</label>`).join('')}
        <label class="c"><input type="checkbox" name="search.includeSenior" ${s.search.includeSenior ? 'checked' : ''}> Include Staff / Lead roles</label></div>
    </div>
    <div class="card"><h2>Automation</h2>
      <p class="small muted">For new jobs at or above these match scores, the app works automatically. Applications always wait for your approval and you always press Submit yourself.</p>
      <div class="form">
        ${field('automation.analyzeMinScore', 'Analyze ATS fit from score', s.automation.analyzeMinScore, 'number', 'min="0" max="101"')}
        ${field('automation.tailorMinScore', 'Tailor a resume from score', s.automation.tailorMinScore, 'number', 'min="0" max="101"')}
        ${field('automation.queueApplicationMinScore', 'Queue an application from score', s.automation.queueApplicationMinScore, 'number', 'min="0" max="101"')}
        ${field('automation.maxTailorsPerDay', 'Max tailored resumes per day', s.automation.maxTailorsPerDay, 'number', 'min="0" max="100"')}
        ${select('automation.outreach', 'Recruiter emails', s.automation.outreach, approval)}
        ${select('automation.followups', 'Follow-up emails', s.automation.followups, approval)}
        ${field('automation.followupDays', 'Follow up after (days, comma separated)', s.automation.followupDays.join(', '))}
        ${field('automation.dailyEmailLimit', 'Max emails per day', s.automation.dailyEmailLimit, 'number', 'min="0" max="50"')}
      </div>
      <p class="small muted">Set a score to 101 to turn that step off. Follow-ups stop as soon as the recruiter replies.</p>
    </div>
    <div class="card"><h2>Application details</h2><p class="small muted">Used to fill application forms. Leave blank anything you prefer to answer yourself.</p><div class="form">
      ${[['firstName', 'First name'], ['lastName', 'Last name'], ['email', 'Email'], ['phone', 'Phone'], ['location', 'Location'], ['linkedin', 'LinkedIn URL'], ['github', 'GitHub URL'], ['portfolio', 'Portfolio URL'], ['currentCompany', 'Current company'], ['noticePeriod', 'Notice period'], ['currentCtc', 'Current CTC'], ['expectedCtc', 'Expected CTC']]
        .map(([k, l]) => field(`applicant.${k}`, l, s.applicant[k])).join('')}
    </div></div>
    <div class="card"><h2>Email</h2><div class="form">${field('email.fromName', 'From name', s.email.fromName)}</div>
      <label class="f">Signature<textarea name="email.signature" style="min-height:80px" placeholder="Defaults to your name, phone and LinkedIn">${esc(s.email.signature)}</textarea></label></div>
    <button class="btn primary">Save settings</button>
  </form>
  <div class="card" style="margin-top:16px"><h2>Company career pages (${companies.length})</h2>
    <p class="small muted">Every search checks these careers pages directly. New ones are added automatically when a LinkedIn or Naukri job links to a company's careers page on a supported system. You can also paste one here.</p>
    <form class="row" data-form="add-company">
      <input type="text" name="url" placeholder="Careers page link, e.g. https://jobs.lever.co/company" required style="flex:3">
      <input type="text" name="name" placeholder="Company name" style="flex:1">
      <button class="btn primary">Add</button>
    </form>
    <p class="small muted">Supported: Greenhouse, Lever, Ashby, SmartRecruiters, Workable, Recruitee. Sites like Workday or company-built pages cannot be read automatically.</p>
    ${extra.length ? `<h3>Found automatically or added by you (${extra.length})</h3><div class="chips">${extra.map((c) => `<span class="chip" title="${esc(c.system)}">${esc(c.name)} <span class="muted">· ${c.origin === 'added' ? 'added' : 'found'}</span></span>`).join('')}</div>` : ''}
    <details><summary class="small">Built-in list (${companies.length - extra.length})</summary><div class="chips" style="margin-top:8px">${companies.filter((c) => c.origin === 'built-in').map((c) => `<span class="chip" title="${esc(c.system)}">${esc(c.name)}</span>`).join('')}</div></details>
  </div>`
}

function settingsFromForm(form) {
  const fd = new FormData(form)
  const out = { search: {}, automation: {}, autoApply: {}, applicant: {}, email: {} }
  for (const [k, v] of fd.entries()) {
    if (k === 'role' || k === 'platform' || k.startsWith('autoApply.activeHours')) continue
    const [group, key] = k.split('.')
    out[group][key] = v
  }
  const aa = out.autoApply
  for (const k of ['enabled', 'dryRun', 'allowIndiaOnsite', 'allowIndiaHybrid', 'allowIndiaRemote', 'allowWorldwideRemoteOpenToIndia', 'applicantDetailsApproved', 'requireApplicationApproval', 'captureSubmissionProof']) aa[k] = fd.has(`autoApply.${k}`)
  for (const k of ['minAtsScore', 'maxApplicationsPerDay', 'maxApplicationsPerCompanyPerDay', 'jobMaxAgeHours']) aa[k] = Number(aa[k])
  const chosen = fd.getAll('platform')
  aa.platforms = Object.fromEntries(Object.keys(overview.settings.autoApply.platforms).map((p) => [p, chosen.includes(p)]))
  aa.activeHours = { start: Number(fd.get('autoApply.activeHours.start')), end: Number(fd.get('autoApply.activeHours.end')) }
  aa.excludedCompanies = String(aa.excludedCompanies ?? '').split('\n').map((c) => c.trim()).filter(Boolean)
  aa.answers = String(aa.answers ?? '').split('\n').map((line) => line.split('=')).filter((p) => p.length >= 2)
    .map(([q, ...a]) => ({ question: q.trim(), answer: a.join('=').trim() })).filter((a) => a.question && a.answer)
  out.search.enabled = fd.has('search.enabled')
  out.search.includeSenior = fd.has('search.includeSenior')
  out.search.roles = fd.getAll('role')
  out.automation.followupDays = String(out.automation.followupDays).split(',').map((d) => Number(d.trim())).filter((d) => d > 0)
  for (const k of ['intervalHours', 'hours']) out.search[k] = Number(out.search[k])
  for (const k of ['analyzeMinScore', 'tailorMinScore', 'queueApplicationMinScore', 'maxTailorsPerDay', 'dailyEmailLimit']) out.automation[k] = Number(out.automation[k])
  return out
}

// ---------------------------------------------------------------------------
// Drawer

async function openDrawer(type, id) {
  drawer = { type, id }
  const d = $('#drawer')
  d.hidden = false
  try {
    $('#drawer-body').innerHTML = await (type === 'job' ? jobDrawer(id) : appDrawer(id))
  } catch (err) {
    $('#drawer-body').innerHTML = `<p>${esc(err.message)}</p>`
  }
}
function closeDrawer() {
  drawer = null
  $('#drawer').hidden = true
}

// ---------------------------------------------------------------------------
// Actions

const ACTIONS = {
  discover: (b) => run(b, () => api('/api/discover', { method: 'POST' }), (r) => `Scanned ${r.scanned} listings: ${r.matched} match, ${r.added} new.`),
  tick: (b) => run(b, () => api('/api/tick', { method: 'POST' }), 'Automation step finished.'),
  'check-replies': (b) => run(b, () => api('/api/replies/check', { method: 'POST' }), (r) => `${r.added} new repl${r.added === 1 ? 'y' : 'ies'}.`),
  analyze: (b) => run(b, () => api(`/api/jobs/${encodeURIComponent(b.dataset.id)}/analyze`, { method: 'POST' }), 'Analysis ready.'),
  tailor: (b) => run(b, () => api(`/api/jobs/${encodeURIComponent(b.dataset.id)}/tailor`, { method: 'POST' }), 'Tailored resume ready.'),
  'create-app': (b) => run(b, () => api('/api/applications', { method: 'POST', body: { jobId: b.dataset.id, approved: true } }), 'Added to applications.'),
  'job-status': (b) => run(b, () => api(`/api/jobs/${encodeURIComponent(b.dataset.id)}/status`, { method: 'POST', body: { status: b.dataset.status } })),
  'find-contacts': (b) => run(b, () => api(`/api/jobs/${encodeURIComponent(b.dataset.id)}/contacts`, { method: 'POST', body: {} }), (r) => `${r.contacts.length} contact(s).${r.providerError ? ` ${r.providerError}` : ''}`),
  'draft-outreach': (b) => run(b, () => api(`/api/applications/${b.dataset.id}/outreach`, { method: 'POST', body: { contactId: b.dataset.contact } }), 'Draft created. Review it in Approvals.'),
  'approve-app': (b) => run(b, () => api(`/api/applications/${b.dataset.id}/approve`, { method: 'POST' }), 'Approved.'),
  'app-status': (b) => run(b, () => api(`/api/applications/${b.dataset.id}`, { method: 'PATCH', body: { status: b.dataset.status } }), 'Updated.'),
  autofill: (b) => {
    const go = (useOriginal) => api(`/api/applications/${b.dataset.id}/autofill`, { method: 'POST', body: { useOriginal } })
    run(b, async () => {
      const r = await go(false)
      if (!r.needsChoice) return r
      // Never swap in the original silently: you decide.
      if (!r.canUseOriginal) throw new Error(`No tailored resume: ${r.error}`)
      if (!window.confirm(`The tailored resume could not be prepared:\n\n${r.error}\n\nUse your original (untailored) resume for this application instead?`)) throw new Error('Autofill cancelled: no tailored resume.')
      return go(true)
    }, (r) =>
      `Form opened in Chrome: filled ${r.filled.length} field(s)${r.resumeAttached ? ` and attached your ${r.resumeKind} resume` : ', but the resume could not be attached'}. ${r.needsAttention ? `${r.needsAttention} question(s) need your answer. ` : ''}Review and press Submit.`)
  },
  regenerate: (b) => run(b, () => api(`/api/jobs/${encodeURIComponent(b.dataset.id)}/tailoring`, { method: 'POST', body: { force: true } }), 'Preparing a new tailored resume…'),
  'approve-email': (b) => run(b, () => api(`/api/emails/${b.dataset.id}/approve`, { method: 'POST' }), 'Approved: it will be sent shortly.'),
  'delete-proof': (b) => {
    if (!window.confirm('Delete this proof?')) return
    run(b, () => api(`/api/applications/${b.dataset.id}/attachments/${b.dataset.att}`, { method: 'DELETE' }), 'Deleted.')
  },
  resume: (b) => run(b, () => api('/api/pause', { method: 'POST', body: { paused: false } }), 'Automation resumed.'),
  'aa-dry': (b) => run(b, () => api(`/api/auto-apply/${encodeURIComponent(b.dataset.id)}/dry-run`, { method: 'POST' }), (r) => `Dry run: ${label(r.status)}${r.reason ? ` — ${r.reason}` : ''}`),
  'aa-live': (b) => {
    if (!window.confirm('Submit this application for real? The employer will receive it.')) return
    run(b, () => api(`/api/auto-apply/${encodeURIComponent(b.dataset.id)}/live-test`, { method: 'POST', body: { confirm: true } }), (r) => `${label(r.status)}${r.reason ? ` — ${r.reason}` : ''}`)
  },
  'aa-resolve': (b) => run(b, () => api(`/api/auto-apply/${encodeURIComponent(b.dataset.id)}/resolve`, { method: 'POST', body: { submitted: b.dataset.submitted === '1' } }), 'Recorded.'),
  'cancel-email': (b) => run(b, () => api(`/api/emails/${b.dataset.id}/cancel`, { method: 'POST' }), 'Discarded.')
}

document.addEventListener('click', (e) => {
  const action = e.target.closest('[data-action]')
  if (action) {
    e.preventDefault()
    e.stopPropagation()
    ACTIONS[action.dataset.action]?.(action)
    return
  }
  const job = e.target.closest('[data-open-job]')
  if (job) return void openDrawer('job', job.dataset.openJob)
  const app = e.target.closest('[data-open-app]')
  if (app) return void openDrawer('app', app.dataset.openApp)
})

document.addEventListener('submit', (e) => {
  const form = e.target.closest('[data-form]')
  if (!form) return
  e.preventDefault()
  const btn = e.submitter
  const id = form.dataset.id
  const fd = new FormData(form)
  switch (form.dataset.form) {
    case 'settings': {
      const next = settingsFromForm(form)
      const goingLive = next.autoApply.enabled && !next.autoApply.dryRun && !overview.autoApply.live
      if (goingLive && !window.confirm(`Turn on LIVE auto-apply? Applications with an initial verified ATS match of at least ${next.autoApply.minAtsScore}% will be submitted without asking you (up to ${next.autoApply.maxApplicationsPerDay} a day).`)) return
      return void run(btn, () => api('/api/settings', { method: 'PUT', body: next }), 'Settings saved.')
    }
    case 'add-company':
      return void run(btn, () => api('/api/companies', { method: 'POST', body: { url: fd.get('url'), name: fd.get('name') } }), (r) => `Watching ${r.company.name}: ${r.openJobs} open job(s) right now.`)
    case 'add-contact':
      return void run(btn, () => api(`/api/jobs/${encodeURIComponent(id)}/contacts`, { method: 'POST', body: { email: fd.get('email'), name: fd.get('name') } }), 'Contact added.')
    case 'app':
      return void run(btn, () => api(`/api/applications/${id}`, { method: 'PATCH', body: { status: fd.get('status'), notes: fd.get('notes') } }), 'Saved.')
    case 'email': {
      const save = () => api(`/api/emails/${id}`, { method: 'PATCH', body: { subject: fd.get('subject'), body: fd.get('body') } })
      if (btn?.name === 'approve') return void run(btn, async () => { await save(); return api(`/api/emails/${id}/approve`, { method: 'POST' }) }, 'Approved: it will be sent shortly.')
      if (btn?.name === 'send') return void run(btn, async () => { await save(); return api(`/api/emails/${id}/send`, { method: 'POST' }) }, (r) => (r.status === 'sent' ? 'Sent.' : `Not sent: ${r.error}`))
      return void run(btn, save, 'Saved.')
    }
  }
})

document.addEventListener('change', async (e) => {
  const input = e.target.closest?.('[data-upload-proof]')
  if (!input?.files?.[0]) return
  const form = new FormData()
  form.append('file', input.files[0])
  try {
    await api(`/api/applications/${input.dataset.uploadProof}/attachments`, { method: 'POST', body: form })
    toast('Proof saved.')
    await rerender()
  } catch (err) {
    toast(err.message, true)
  }
})

$('#drawer-close').onclick = closeDrawer
document.addEventListener('keydown', (e) => e.key === 'Escape' && closeDrawer())
$('#pause').onclick = (e) => run(e.currentTarget, () => api('/api/pause', { method: 'POST', body: { paused: !overview.settings.paused } }))
window.addEventListener('hashchange', () => {
  closeDrawer()
  route()
})
route()
setInterval(() => !drawer && document.visibilityState === 'visible' && !document.activeElement?.matches('input, textarea, select') && route(), 60_000)

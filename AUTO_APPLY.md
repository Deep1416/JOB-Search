# Auto-apply: implementation notes and progress

Status: **on by default and live.** When the app starts, it searches, verifies and submits qualifying applications by itself. You only step in for jobs sent to manual review. **Pause automation** stops everything, and a pause you set is never lifted automatically. Turning auto-apply off, or turning dry run on, in Settings is remembered across restarts.

## Phase progress

| Phase | Status | Notes |
|---|---|---|
| 1. Repository audit | Done | See "Audit" below |
| 2. Database and settings | Done | `autoapply` table, `autoapply_keys` table, `autoApply` settings with migration from the first version |
| 3. Eligibility engine | Done | `src/application-eligibility.ts` |
| 4. Persistent queue | Done | `src/auto-apply.ts` |
| 5. Browser adapters | Done for Greenhouse, Lever, Ashby | Other systems inspected and kept manual (see below) |
| 6. Dashboard | Done | Overview card, Auto-apply tab, Jobs filters, Applications columns, Settings section |
| 7. Tests and dry run | Done | 73 Vitest tests (42 for auto-apply); real-Chrome dry runs on local fixture forms; read-only eligibility audit of stored jobs |
| 8. Live activation | Done | On and live by default (November 2026 update) |

## Audit (before the change)

- **Approval:** `createApplication(jobId, approved)` in `engine.ts`; applications start `pending_approval` and are approved in the Approvals tab. Outreach emails have their own approval (`automation.outreach`), unchanged.
- **Job model:** `JobRecord` (`types.ts`) holds `ScoredJob` plus the ATS `analysis` and `resumeId`. Posting dates came from each source's own field. Greenhouse fell back to `updated_at`, and boards and JSearch report their own dates.
- **ATS analysis:** `ats.ts`. An AI keyword extraction with evidence quotes checked against the resume, plus a dictionary fallback that auto-apply does not trust.
- **Browser:** `apply.ts`. A persistent Chrome profile that fills forms and attaches the resume. It never pressed Submit.
- **Scheduler:** `engine.ts` `tick()` every 5 minutes; discovery every 6 hours.

## Database

Created on startup (`db.ts`), no separate migration step:

- `autoapply`: one row per job (`id` = job id): status, eligibility decision with every check, resume used, form URL, vacancy keys, confirmation, proof attachment, reason, attempts and full state history.
- `autoapply_keys (key PRIMARY KEY, job_id)`: reserved vacancy identities (requisition id, canonical URL, company + title). Reserving is one transaction, so two listings of the same vacancy cannot both be queued.
- Status rename `needs_manual_review` → `manual_review` is applied in place.
- Settings: old `mode` / `captureProof` / `maxApplicationsPerCompany` are read as `dryRun` / `captureSubmissionProof` / `maxApplicationsPerCompanyPerDay`.

## Eligibility (`checkEligibility`, then `canAutoApply`)

All must pass. Each check is stored and shown on the job.

1. **Posted within 24 hours**, by the employer's own publish time: Greenhouse `first_published`, Lever `createdAt`, Ashby/Recruitee `published_at`, SmartRecruiters `releasedDate`. For board or JSearch listings that link to Greenhouse, Lever or Ashby, the first-published time is looked up from that system's API. Not accepted: board dates, JSearch estimates, last-updated times, date-only Workable dates, or a missing time.
2. **Initial verified ATS score of at least 40, unrounded** (39.9 blocked, 40.0 eligible). The score compares the job with your *original* resume: it comes from the AI analysis, is recomputed on your current resume, and every matched skill must appear in the resume. A missing required skill or degree blocks the job whatever the score.
   - Before applying, a **tailored resume is required**. It must pass the factual check against your original: same employers, titles, dates, education, achievements and contact details, and no skill or standalone number (years, metrics) that isn't in the original. The app never falls back to the untailored resume; if tailoring fails, the job goes to manual review.
   - Both scores are recorded: the initial score, and the same keywords scored against the tailored resume. The tailored score has no minimum.
3. **Mandatory qualifications:** no required keyword missing; a mandatory degree must be on the resume; required years of experience must fit; the title must not be more senior than your experience.
4. **India:**
   - accepted: based in India (onsite, hybrid or remote per your settings), remote and explicitly open to India, or worldwide remote with no exclusion;
   - blocked: "US only", "must live in…", "authorized to work in…", citizenship or clearance requirements, relocation abroad;
   - a bare "Remote", or "APAC", goes to manual review.
5. Your roles, company exclusions and duplicates (requisition id, canonical URL, company + title, existing applications).
6. A valid resume file (a real PDF or DOCX), your application details present and approved, a supported form, and that platform enabled.
7. At submit time (`canAutoApply`, inside the same transaction that claims the Submit): auto-apply on, not a dry run, not paused, at most 20 per India calendar day (unknown outcomes count), and the per-company limit.

## Queue

`queued → verifying → preparing_resume → opening_application → filling_form → submitting → submitted`, ending in `dry_run_complete`, `manual_review`, `submission_unknown`, `failed` or `skipped`.

- **One at a time:** one job per scheduler tick, inside the engine's exclusive lock.
- **Atomic claims:** each step is claimed with `UPDATE … WHERE status IN (…)`.
- **Two pause checks:** before starting, and inside the submit transaction.
- **Restart:** jobs stopped before Submit are re-queued; a job stopped during `submitting` becomes `submission_unknown`.
- **Retries:** an error before Submit is retried once. Anything after Submit is never retried.

## Browser adapters and what was inspected

Live application forms were inspected read-only (nothing submitted) in November 2026:

| System | Seen on the live form | Auto-submit |
|---|---|---|
| Greenhouse | Invisible reCAPTCHA Enterprise; required searchable dropdowns (country, location) and custom questions | Yes, when every required question has your approved answer |
| Lever | hCaptcha; required "how did you hear" radios and custom dropdowns | Yes, same rule |
| Ashby | Invisible reCAPTCHA Enterprise; required custom text questions | Yes, same rule |
| SmartRecruiters | DataDome bot wall in front of the form | No: manual only |
| Workable | Cloudflare Turnstile bot protection | No: manual only |
| Recruitee | Form on the company's own domain behind an "Apply now" step | No: manual only |
| LinkedIn, Naukri, Indeed, Workday, company sites | — | No: manual only |

**What the filler does:** it fills your verified details and only the answers you saved. Dropdowns and Yes/No questions must exactly match an option. Consent and declaration checkboxes are never ticked.

**It stops for manual review on:**
- a visible CAPTCHA, a bot wall, or a sign-in or verification-code step;
- the wrong job on the page;
- a resume that won't attach;
- any unanswered required question.

**Confirmation:** a submission counts only on a confirmation URL (Greenhouse `/confirmation`, Lever `/thanks`) or confirmation text. A screenshot and any reference number are saved.

**Not yet proven:** no real employer form has been submitted. The first live test (below) is the end-to-end check.

## What you need to do

Nothing to switch on. The Overview card shows **Running / Paused / Off / Dry run / Error** and lists anything blocking submissions:

1. `OPENAI_API_KEY` in `.env`: a verified ATS score needs the AI analysis.
2. Your resume file: Overview → **Replace resume** once, if the card asks.
3. Name, email and phone in Settings → Application details (filled from your resume).
4. If automation is paused, **Resume automation**.

Optional, so more forms can be completed without you:
- Saved answers, e.g. `country = India`, `require visa sponsorship = No`.
- The box allowing notice period, CTC and current company to be filled without asking (off by default).

To practise first, turn **Dry run** on in Settings. To stop for good, turn Auto-apply off. Both are remembered. Recruiter emails are unaffected and keep their own approval setting.

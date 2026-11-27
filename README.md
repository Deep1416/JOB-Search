# Job Assistant

An AI job search assistant that runs on your machine. It finds fresh SDE, frontend, backend and full stack jobs that fit your resume, measures ATS fit, writes a tailored resume for each job (without inventing anything), helps you apply, finds recruiter contacts, sends outreach and follow-ups, and tracks everything on one dashboard.

**You stay in control.** Emails wait for your approval by default, and a **Pause automation** button stops everything. Applications that pass strict checks are submitted for you (auto-apply, see below); everything else waits for you.

## Quick start

```bash
npm install
cp .env.example .env      # add your keys (see below), then:
npm start                 # http://localhost:4321
```

1. **Overview** → upload your resume (PDF or DOCX).
2. **Settings** → check your search (roles, location, hours) and your application details (name, phone, notice period, CTC…).
3. Click **Search for jobs now**. After that, the app searches every 6 hours on its own while it is running.

## How it works

| Step | What happens | Your control |
|---|---|---|
| 1. Find jobs | Searches 70+ company career pages (Greenhouse, Lever, Ashby, SmartRecruiters, Workable, Recruitee), remote job boards, and optionally LinkedIn/Naukri/Indeed via JSearch and Adzuna. Keeps jobs posted in your time window, for your roles, in India or remote-open-to-India. | Roles, location, window, interval in Settings |
| 2. Match | Scores each job against your resume. With AI, extracts the job's ATS keywords, marks which ones your resume proves (with a quote), lists missing ones and honest suggestions. | Shown on each job |
| 3. Tailored resume | Rewrites the summary, skills order and bullet wording for the job, aiming for 80%+ ATS keyword coverage. Saved as DOCX and PDF. | Preview, changes list and checks on each job |
| 4. Apply | Approved applications open in Chrome with your details filled in and the tailored resume attached. You answer custom questions and press Submit; the app records the application when the confirmation page appears. Optionally, **auto-apply** submits high-match applications for you (see below). | Approve in **Approvals**, or turn on auto-apply |
| 5. Track | Every application has a status (pending approval → approved → applied → interview / offer / rejected / no response), the resume used, emails, replies, notes and full history. | Change status and notes anytime |
| 6. Recruiter contacts | Emails published in the job posting, plus Hunter.io's directory of published professional emails (filtered to recruiting/HR). You can add contacts manually. | Shown per job |
| 7. Outreach | Drafts a short, specific email for the job, with the tailored resume attached, sent from your own mailbox. | Edit, approve, send or discard in **Approvals** |
| 8. Follow-ups | If there is no reply after 5 and 12 days, drafts a polite follow-up in the same thread. Stops as soon as the recruiter replies. | Days and approval mode in Settings |
| 9. Replies | Reads replies from contacted recruiters (IMAP), classifies them (interview, rejection, question, auto-reply) and updates the application. | **Emails** tab and each application |

### Auto-apply (on by default)

While the app runs, jobs that pass every check are submitted for you, with no approval step. Turn it off, or switch on **Dry run**, in **Settings → Auto-apply**. Up to 20 are submitted per day (India time), one at a time. Recruiter emails are not affected and keep their own approval setting.

A job qualifies only if all of these hold:

- **Fresh:** first posted within 24 hours, according to the employer's own tracking system.
- **Good match:** an initial verified ATS match (against your original resume) of at least 40, with no required skill, degree or experience missing.
- **Verified tailored resume:** the job-specific resume must pass the factual check (no new skills, numbers, employers, titles or dates). The original and tailored scores are both shown.
- **Open to you:** in India, or remote and explicitly open to India.
- **Applicable:** on a Greenhouse, Lever or Ashby form, with every required question covered by your details or answers you approved.

The app stops and sends the job to manual review if it meets any of these:

- a CAPTCHA or bot check;
- a sign-in step or verification code;
- an unanswered question;
- the wrong page.

An application counts as submitted only once a confirmation appears, and a screenshot is saved. Without a confirmation, the status is "submission unknown"; the app never retries it, and you mark whether it went through. **Pause automation** stops everything.

Details, the eligibility rules, and which platforms stay manual (Workable, SmartRecruiters, Recruitee, LinkedIn, Naukri, Workday…) are in [AUTO_APPLY.md](AUTO_APPLY.md).

### Honest tailoring

Tailored resumes only reword and reorder what your resume already says. The app enforces this in code, not just in the AI prompt:

- employers, titles, dates, education and contact details are copied from your original, never generated;
- a rewritten bullet that introduces a skill your resume does not mention, or any number that was not in the original bullet, is rejected and the original bullet is kept;
- a skill is added to the skills list only if the AI quotes proof from your resume and the quote is really there.

If a job needs skills you do not have, the ATS score stays below 80% and the resume page tells you which ones, instead of faking them.

### Automation settings

For new jobs, the app can analyze, tailor and queue applications automatically above a match score (Settings → Automation; 101 turns a step off). Limits: tailored resumes per day (default 10) and emails per day (default 15), with a few minutes between automatic sends. Outreach and follow-ups can be set to **wait for my approval** (default) or **send automatically**.

## Keys (`.env`)

| Key | Enables |
|---|---|
| `OPENAI_API_KEY` | ATS keyword analysis, tailored resumes, personalised emails, reply classification, AI job ranking. Uses OpenAI (`gpt-4.1-mini` by default; set `OPENAI_MODEL` to change it). `ANTHROPIC_API_KEY` (Claude) works instead if you prefer. |
| `SMTP_USER`, `SMTP_PASS` | Sending emails and reading replies from your mailbox. For Gmail, use an [App Password](https://myaccount.google.com/apppasswords) (needs 2-Step Verification). |
| `HUNTER_API_KEY` | Recruiter emails from [Hunter.io](https://hunter.io/api). |
| `JSEARCH_API_KEY` | LinkedIn, Naukri, Indeed, Glassdoor listings via Google for Jobs ([RapidAPI](https://rapidapi.com/letscrape-6bRBa3QguO5/api/jsearch)). **Recommended for India**: most Indian companies' career sites have no public API. |
| `ADZUNA_APP_ID`, `ADZUNA_APP_KEY` | [Adzuna](https://developer.adzuna.com) India listings. |

Without an AI key the app still finds and scores jobs, tracks applications and sends template emails, but cannot tailor resumes.

## Good to know

- **Why it does not submit applications for you:** forms have custom questions, CAPTCHAs and legal declarations that must be answered truthfully under your name, and LinkedIn and Naukri do not allow automated applying. The app fills everything standard so applying takes about a minute.
- **Email etiquette:** keep outreach personal and low-volume. The daily cap and approval queue are there so your mailbox is not flagged as spam.
- **Privacy:** everything (resume, jobs, applications, emails) is stored in `data/` on your machine. Your resume and job text go to OpenAI (or Anthropic) only for AI features, and to your mail provider only when you send an email.
- **Chrome:** autofill and PDF resumes use your installed Google Chrome, with a separate profile in `data/browser-profile`.
- The scheduler runs while `npm start` is running. Keep it open (or run it at login) for automatic searches and follow-ups.

## Command line

```bash
npm run find -- --resume ~/Downloads/resume.docx   # search and save jobs to the dashboard
npm run find -- --hours 72 --roles frontend,fullstack --location remote
```

## Development

```bash
npm test          # unit tests (no network, no AI)
npm run typecheck
npm run dev       # server with reload
```

Adding a company: find its careers page (`boards.greenhouse.io/<slug>`, `jobs.lever.co/<slug>` or `jobs.ashbyhq.com/<slug>`) and add `{ "name", "ats", "slug" }` to `companies.json`.

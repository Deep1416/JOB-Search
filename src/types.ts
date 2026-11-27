export type Role = 'sde' | 'frontend' | 'backend' | 'fullstack'

export const ROLES: readonly Role[] = ['sde', 'frontend', 'backend', 'fullstack']

export const ROLE_LABELS: Record<Role, string> = {
  sde: 'Software Engineer / SDE',
  frontend: 'Frontend Developer',
  backend: 'Backend Developer',
  fullstack: 'Full Stack Developer'
}

/** india: located in India; remote: remote roles open to India; anywhere: no filter. */
export type LocationMode = 'india+remote' | 'india' | 'remote' | 'anywhere'

/** A job as returned by a source, before filtering and scoring. */
export interface RawJob {
  /** Unique within its source. */
  id: string
  title: string
  company: string
  location: string
  remote: boolean
  url: string
  /** Epoch milliseconds. */
  postedAt: number
  /** Plain text, used for skill matching. */
  description: string
  /** e.g. "Greenhouse · Stripe careers", "Remotive", "LinkedIn (via JSearch)". */
  source: string
  /** Company career pages are preferred when the same job appears twice. */
  kind: 'career-page' | 'job-board'
  salary?: string
  /** Other links to the same job (used to discover company career pages). */
  links?: string[]
  /**
   * Where `postedAt` came from. Only `employer` (the employer's own tracking
   * system's publish date) proves when a job was first posted.
   */
  postedAtSource?: PostedAtSource
}

/**
 * employer: publish/creation time from the employer's tracking system.
 * employer-date-only: a publish date without a time (cannot prove "within 24 hours").
 * updated: last-updated time (not the original posting).
 * board: when a job board listed it. estimated: "posted 3 hours ago" style.
 */
export type PostedAtSource = 'employer' | 'employer-date-only' | 'updated' | 'board' | 'estimated'

export interface Profile {
  name: string | null
  /** Canonical skill names found in the resume. */
  skills: string[]
  yearsExperience: number | null
  /** Roles the resume suggests, used as the default search. */
  suggestedRoles: Role[]
}

export interface ScoredJob extends RawJob {
  roles: Role[]
  score: number
  matchedSkills: string[]
  missingSkills: string[]
  /** 'stretch' = title is more senior than the resume. */
  seniority: 'fit' | 'stretch'
  ageHours: number
  /** Not seen in an earlier search. */
  isNew: boolean
  ai?: { score: number; verdict: 'apply' | 'maybe' | 'skip'; reason: string }
  /** First-published time looked up from the employer's tracking system (null: looked up, not available). */
  employerPostedAt?: number | null
}

export interface SearchOptions {
  roles: Role[]
  location: LocationMode
  /** Only jobs posted within this many hours. */
  hours: number
  includeSenior: boolean
  useAi: boolean
}

export interface SourceReport {
  source: string
  fetched: number
  error?: string
}

export interface SearchResult {
  jobs: ScoredJob[]
  sources: SourceReport[]
  /** Jobs fetched before filtering. */
  scanned: number
  aiRanked: boolean
  aiError?: string
  searchedAt: number
}

// ---------------------------------------------------------------------------
// Application platform

export type JobStatus = 'new' | 'shortlisted' | 'dismissed' | 'applied'

export interface JobRecord {
  id: string
  job: ScoredJob
  status: JobStatus
  foundAt: number
  analysis: JobAnalysis | null
  /** Latest tailored resume for this job. */
  resumeId: string | null
}

export interface Keyword {
  term: string
  importance: 'required' | 'preferred'
  inResume: boolean
  /** Quote from the resume that shows the skill (verified to exist). */
  evidence?: string
}

export interface JobAnalysis {
  keywords: Keyword[]
  /** Weighted keyword coverage of the master resume, 0-100. */
  atsScore: number
  matched: string[]
  missing: string[]
  suggestions: string[]
  ai: boolean
  analyzedAt: number
}

export interface MasterResume {
  contact: { name: string; email: string; phone: string; location: string; links: string[] }
  headline: string
  summary: string
  skills: { category: string; items: string[] }[]
  experience: { company: string; title: string; location: string; start: string; end: string; bullets: string[] }[]
  projects: { name: string; tech: string; bullets: string[] }[]
  education: { degree: string; institution: string; dates: string; details: string }[]
  achievements: string[]
}

export interface TailoredResume {
  id: string
  jobId: string
  createdAt: number
  resume: MasterResume
  atsBefore: number
  atsAfter: number
  /** What was changed, for review. */
  changes: string[]
  /** Edits the safety checks rejected, and keywords that cannot be added honestly. */
  warnings: string[]
  files: { docx: string; pdf: string | null }
  /** Upload time of the original resume it was made from: a newer upload makes it outdated. */
  sourceVersion?: number
  /** Passed the factual check against the original. Versions that failed are kept for review but never used. */
  verified?: boolean
  verifyProblem?: string | null
}

export type ApplicationStatus =
  | 'pending_approval'
  | 'approved'
  | 'applied'
  | 'interview'
  | 'offer'
  | 'rejected'
  | 'withdrawn'
  | 'no_response'

export const APPLICATION_STATUSES: readonly ApplicationStatus[] = [
  'pending_approval', 'approved', 'applied', 'interview', 'offer', 'rejected', 'withdrawn', 'no_response'
]

export interface Application {
  id: string
  jobId: string
  resumeId: string | null
  status: ApplicationStatus
  createdAt: number
  appliedAt: number | null
  updatedAt: number
  notes: string
  /** Proof of applying: confirmation-page screenshots and files you upload. */
  attachments?: Attachment[]
}

export interface Attachment {
  id: string
  name: string
  /** Path on disk. */
  file: string
  mime: string
  /** confirmation = captured automatically when the "thank you" page appeared. */
  kind: 'confirmation' | 'upload'
  addedAt: number
}

export interface Contact {
  id: string
  jobId: string
  company: string
  name: string | null
  email: string
  title: string | null
  source: 'job-description' | 'hunter' | 'prospeo' | 'manual'
  /** Provider confidence 0-100, when known. */
  confidence: number | null
  createdAt: number
}

export type EmailStatus = 'draft' | 'approved' | 'sent' | 'failed' | 'cancelled'

export interface Email {
  id: string
  applicationId: string
  contactId: string
  kind: 'outreach' | 'followup'
  followupNumber: number
  subject: string
  body: string
  status: EmailStatus
  createdAt: number
  sentAt: number | null
  messageId: string | null
  /** Message this one replies to (follow-ups thread under the outreach email). */
  inReplyTo: string | null
  error: string | null
  attachResumeId: string | null
}

export type ReplyCategory = 'interview' | 'rejection' | 'positive' | 'info_request' | 'auto_reply' | 'other'

export interface Reply {
  id: string
  applicationId: string
  emailId: string | null
  from: string
  subject: string
  snippet: string
  receivedAt: number
  category: ReplyCategory
}

export interface ActivityEvent {
  id: string
  at: number
  applicationId: string | null
  jobId: string | null
  type: string
  detail: string
}

// ---------------------------------------------------------------------------
// Auto-apply

export type AutoApplyStatus =
  | 'queued'
  | 'verifying'
  | 'preparing_resume'
  | 'opening_application'
  | 'filling_form'
  | 'submitting'
  | 'submitted'
  /** Dry run: everything up to Submit worked; nothing was sent. */
  | 'dry_run_complete'
  | 'manual_review'
  | 'submission_unknown'
  | 'failed'
  | 'skipped'

export interface EligibilityCheck {
  key: string
  ok: boolean
  detail: string
  /** A failure that you can still handle by hand (e.g. an unsupported form). */
  manual?: boolean
}

export interface EligibilityDecision {
  eligible: boolean
  /** Weighted keyword coverage recomputed on your current resume, unrounded. */
  verifiedAtsScore: number | null
  /** The failed checks, in words. */
  reasons: string[]
  /** Not eligible, but you can still apply by hand (unsupported form, unclear location...). */
  requiresManualReview: boolean
  route: 'auto' | 'manual_review' | 'skip'
  checks: EligibilityCheck[]
  decidedAt: number
}

export interface AutoApplyRecord {
  /** The job id: one record per job. */
  id: string
  jobId: string
  applicationId: string | null
  company: string
  title: string
  /** Where the job was found, e.g. "Greenhouse · GitLab careers". */
  source: string
  /** The posting. */
  jobUrl: string
  /** The application form. */
  url: string | null
  status: AutoApplyStatus
  /** Set when the record is processed: true = simulated, nothing submitted. */
  dryRun: boolean | null
  /** Initial ATS score: the job against your original resume (unrounded). */
  atsScore: number | null
  /** The same keywords against the tailored resume that was sent. */
  tailoredAtsScore: number | null
  eligibility: EligibilityDecision
  /** Identities of the vacancy (requisition id, canonical URL, company + title) used to stop duplicates. */
  keys: string[]
  /** The resume sent: always a verified tailored resume for auto-apply. */
  resume: { file: string; kind: 'tailored' | 'original'; resumeId: string | null } | null
  filled: string[]
  /** Required questions the app could not answer. */
  unresolved: string[]
  submittedAt: number | null
  confirmation: string | null
  proofId: string | null
  reason: string | null
  /**
   * Why it stopped before Submit. temporary: an automation problem (page did
   * not load or match, tailoring error...), retried automatically after a
   * fresh eligibility check. needs_you: CAPTCHA, sign-in, a question only you
   * can answer. ineligible: a rule failed (qualifications, form, location...).
   */
  issue?: 'temporary' | 'needs_you' | 'ineligible' | null
  /** Automatic retries used after temporary problems (at most 3). */
  autoRetries?: number
  /** When a temporary problem may be retried. */
  retryAt?: number | null
  attempts: number
  history: { at: number; status: AutoApplyStatus; detail: string }[]
  createdAt: number
  updatedAt: number
}

export interface AutoApplySettings {
  /** On by default. */
  enabled: boolean
  /** Fill and check forms but never press Submit. Off by default. */
  dryRun: boolean
  /** When you last switched auto-apply or dry run yourself; until then the defaults apply. */
  switchedAt: number | null
  /** The initial ATS score (your original resume, unrounded) must be at least this. */
  minAtsScore: number
  /** Never more than 20. */
  maxApplicationsPerDay: number
  /** Only jobs first posted within this many hours (24 at most). */
  jobMaxAgeHours: number
  locationPreference: 'india'
  allowIndiaOnsite: boolean
  allowIndiaHybrid: boolean
  allowIndiaRemote: boolean
  allowWorldwideRemoteOpenToIndia: boolean
  autoSubmitSupportedForms: boolean
  /** true: live submissions still wait for you to approve each application. */
  requireApplicationApproval: boolean
  maxApplicationsPerCompanyPerDay: number
  captureSubmissionProof: boolean
  /**
   * You allowed notice period, CTC and current company to be filled without
   * you. Name, email, phone, location and profile links are always used.
   */
  applicantDetailsApproved: boolean
  /** Supported systems you allow auto-apply on. */
  platforms: Record<string, boolean>
  excludedCompanies: string[]
  /** Hours (India time) when applications may be submitted; start = end means any time. */
  activeHours: { start: number; end: number }
  /** Answers you approved for custom questions: used when the question contains `question`. */
  answers: { question: string; answer: string }[]
  // Safety checks: always on (the settings API keeps them true).
  requireVerifiedAtsScore: boolean
  requireVerifiedResume: boolean
  requireMandatoryQualifications: boolean
  skipUnansweredCustomQuestions: boolean
  stopOnCaptcha: boolean
  stopOnMfa: boolean
  preventDuplicates: boolean
  requireSubmissionConfirmation: boolean
  respectGlobalPause: boolean
}

export type Approval = 'approve' | 'auto'

export interface Settings {
  /** Stops every automated action (discovery, tailoring, sending). */
  paused: boolean
  search: {
    enabled: boolean
    intervalHours: number
    roles: Role[]
    location: LocationMode
    hours: number
    includeSenior: boolean
  }
  automation: {
    /** Jobs at or above these keyword scores are processed automatically. */
    analyzeMinScore: number
    tailorMinScore: number
    queueApplicationMinScore: number
    maxTailorsPerDay: number
    outreach: Approval
    followups: Approval
    /** Days after the outreach email to send each follow-up if there is no reply. */
    followupDays: number[]
    dailyEmailLimit: number
  }
  /** Submitting applications without per-application approval. Never applies to emails. */
  autoApply: AutoApplySettings
  /** Used to fill application forms. */
  applicant: {
    firstName: string
    lastName: string
    email: string
    phone: string
    location: string
    linkedin: string
    github: string
    portfolio: string
    currentCompany: string
    noticePeriod: string
    currentCtc: string
    expectedCtc: string
  }
  email: { fromName: string; signature: string }
}

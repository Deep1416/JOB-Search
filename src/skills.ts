/**
 * Skills recognised in resumes and job descriptions. Each canonical name has
 * a pattern that also matches its common spellings. Patterns are matched
 * case-insensitively unless `caseSensitive` is set (for words like "Go").
 */
interface SkillDef {
  name: string
  pattern: string
  caseSensitive?: boolean
}

// (?<![\w.+#]) / (?![\w+#]) act as word boundaries that also respect "C++", "C#", ".NET".
const B = '(?<![\\w.+#-])'
const E = '(?![\\w+#])'

const DEFS: SkillDef[] = [
  // Languages
  { name: 'JavaScript', pattern: 'javascript|ecmascript|es6\\+?|\\bjs\\b' },
  { name: 'TypeScript', pattern: 'typescript|\\bts\\b' },
  { name: 'Python', pattern: 'python' },
  { name: 'Java', pattern: 'java(?!\\s*script)' },
  { name: 'Kotlin', pattern: 'kotlin' },
  { name: 'Go', pattern: 'golang|Go(?=\\s*(?:,|/|and|or|\\)|lang))', caseSensitive: true },
  { name: 'Rust', pattern: 'rust(?:lang)?' },
  { name: 'C++', pattern: 'c\\+\\+|cpp' },
  { name: 'C#', pattern: 'c#|\\.net(?: core)?|dotnet' },
  { name: 'PHP', pattern: 'php|laravel' },
  { name: 'Ruby', pattern: 'ruby|rails' },
  { name: 'SQL', pattern: 'sql' },
  { name: 'HTML', pattern: 'html5?' },
  { name: 'CSS', pattern: 'css3?|scss|sass' },
  // Frontend
  { name: 'React', pattern: 'react(?:\\.?js)?(?!\\s*native)' },
  { name: 'React Native', pattern: 'react\\s*native' },
  { name: 'Next.js', pattern: 'next\\.?js' },
  { name: 'Redux', pattern: 'redux(?: toolkit)?' },
  { name: 'Angular', pattern: 'angular(?:js)?' },
  { name: 'Vue', pattern: 'vue(?:\\.?js)?|nuxt' },
  { name: 'Svelte', pattern: 'svelte(?:kit)?' },
  { name: 'Tailwind CSS', pattern: 'tailwind(?:\\s*css)?' },
  { name: 'Storybook', pattern: 'storybook' },
  { name: 'Webpack/Vite', pattern: 'webpack|vite' },
  // Backend
  { name: 'Node.js', pattern: 'node(?:\\.?js)?' },
  { name: 'Express', pattern: 'express(?:\\.?js)?' },
  { name: 'NestJS', pattern: 'nest\\.?js' },
  { name: 'Django', pattern: 'django' },
  { name: 'FastAPI', pattern: 'fast\\s*api' },
  { name: 'Flask', pattern: 'flask' },
  { name: 'Spring Boot', pattern: 'spring(?:\\s*boot)?' },
  { name: 'REST APIs', pattern: 'restful(?:\\s*apis?)?|rest\\s*(?:apis?|services|endpoints)' },
  { name: 'GraphQL', pattern: 'graphql' },
  { name: 'gRPC', pattern: 'grpc' },
  { name: 'Microservices', pattern: 'micro-?services?' },
  { name: 'WebSockets', pattern: 'web\\s*sockets?|socket\\.io' },
  { name: 'Kafka', pattern: 'kafka' },
  { name: 'RabbitMQ', pattern: 'rabbitmq' },
  // Data
  { name: 'PostgreSQL', pattern: 'postgres(?:ql)?' },
  { name: 'MySQL', pattern: 'mysql' },
  { name: 'MongoDB', pattern: 'mongo(?:db)?|mongoose' },
  { name: 'Redis', pattern: 'redis' },
  { name: 'Elasticsearch', pattern: 'elastic\\s*search' },
  { name: 'DynamoDB', pattern: 'dynamo\\s*db' },
  { name: 'Prisma', pattern: 'prisma' },
  // Cloud and DevOps
  { name: 'AWS', pattern: 'aws|amazon web services|lambda|ec2|s3' },
  { name: 'GCP', pattern: 'gcp|google cloud' },
  { name: 'Azure', pattern: 'azure' },
  { name: 'Docker', pattern: 'docker|containeri[sz]ation' },
  { name: 'Kubernetes', pattern: 'kubernetes|k8s' },
  { name: 'Terraform', pattern: 'terraform' },
  { name: 'CI/CD', pattern: 'ci\\s*/\\s*cd|github actions|jenkins|gitlab ci|continuous (?:integration|delivery|deployment)' },
  { name: 'Git', pattern: 'git(?:hub|lab)?' },
  { name: 'Linux', pattern: 'linux|unix' },
  // Practices
  { name: 'Testing', pattern: 'jest|vitest|mocha|pytest|cypress|playwright|unit tests?|tdd|integration tests?' },
  { name: 'System Design', pattern: 'system design|distributed systems?|scalab(?:le|ility)' },
  { name: 'Data Structures & Algorithms', pattern: 'data structures|algorithms|dsa' },
  { name: 'Authentication', pattern: 'oauth2?|jwt|authentication|rbac|sso' },
  { name: 'LLM / AI', pattern: 'llms?|openai|generative ai|gen ?ai|langchain|rag' }
]

const COMPILED = DEFS.map((d) => ({
  name: d.name,
  regex: new RegExp(`${B}(?:${d.pattern})${E}`, d.caseSensitive ? '' : 'i')
}))

export const ALL_SKILLS = DEFS.map((d) => d.name)

/** Canonical skills mentioned in the text, in dictionary order. */
export function findSkills(text: string): string[] {
  return COMPILED.filter((s) => s.regex.test(text)).map((s) => s.name)
}

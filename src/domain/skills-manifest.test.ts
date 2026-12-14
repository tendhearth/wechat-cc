import { describe, expect, it } from 'vitest'
import {
  FORBIDDEN_SKILL_FILES,
  SKILL_SLUG_RE,
  VENDOR_LOCKIN_KEYS,
  classifySkillFile,
  isForbiddenSkillFile,
  isValidSkillSlug,
  parseSkillFrontmatter,
  sanitizeSkillMarkdown,
} from './skills-manifest'

describe('isValidSkillSlug', () => {
  it('accepts lowercase slugs up to 64 chars', () => {
    for (const s of ['a', 'pdf', 'web-research', 'my_skill-2', '0day', 'a'.repeat(64)]) expect(isValidSkillSlug(s)).toBe(true)
  })
  it('rejects uppercase, leading punctuation, separators, traversal, and over-length', () => {
    for (const s of ['', 'A', 'Pdf', '-x', '_x', '.hidden', 'a/b', 'a\\b', '..', 'a b', 'a.b', 'a'.repeat(65), 'ä'])
      expect(isValidSkillSlug(s)).toBe(false)
    expect(SKILL_SLUG_RE.source).toBe('^[a-z0-9][a-z0-9_-]{0,63}$')
  })
})

describe('parseSkillFrontmatter', () => {
  it('reads name and description from simple frontmatter', () => {
    const md = '---\nname: pdf-tools\ndescription: Work with PDF files\nlicense: MIT\n---\n# PDF\n'
    expect(parseSkillFrontmatter(md)).toEqual({ name: 'pdf-tools', description: 'Work with PDF files', hasVendorLockIn: false, lockInReasons: [] })
  })

  it('handles quotes, comments, CRLF, BOM, and block scalars', () => {
    expect(parseSkillFrontmatter('---\nname: "quoted \\"x\\""\ndescription: \'it\'\'s\'\n---\n')).toMatchObject({ name: 'quoted "x"', description: "it's" })
    expect(parseSkillFrontmatter('\uFEFF---\r\nname: crlf # trailing comment\r\ndescription: ok\r\n---\r\nbody')).toMatchObject({ name: 'crlf', description: 'ok' })
    expect(parseSkillFrontmatter('---\nname: x\ndescription: >\n  folded line one\n  line two\nother: 1\n---\n').description).toBe('folded line one line two')
    expect(parseSkillFrontmatter('---\nname: x\ndescription: |\n  keep\n  lines\n---\n').description).toBe('keep\nlines')
    expect(parseSkillFrontmatter('---\nname: x\ndescription: plain\n  continued\n---\n').description).toBe('plain continued')
  })

  it('ignores nested name keys and unclosed / non-leading frontmatter', () => {
    expect(parseSkillFrontmatter('---\nmeta:\n  name: nested\nname: top\n---\n').name).toBe('top')
    expect(parseSkillFrontmatter('---\nname: x\nno closing fence\n')).toEqual({ hasVendorLockIn: false, lockInReasons: [] })
    expect(parseSkillFrontmatter('# title\n---\nname: x\n---\n')).toEqual({ hasVendorLockIn: false, lockInReasons: [] })
    expect(parseSkillFrontmatter('')).toEqual({ hasVendorLockIn: false, lockInReasons: [] })
  })

  it('flags every vendor lock-in key (any case / separator, nested too) and @synced markers', () => {
    expect([...VENDOR_LOCKIN_KEYS]).toEqual(['accountUuid', 'organizationUuid', 'oauthToken', 'syncedFrom'])
    const md = [
      '---',
      'name: s',
      'accountUuid: 1111',
      'organization_uuid: 2222',
      'meta:',
      '  OAuthToken: "sk-xyz"',
      'syncedFrom: claude.ai',
      '# @synced 2026-12-01',
      '---',
      'body mentions accountUuid: but body is not frontmatter',
    ].join('\n')
    const fm = parseSkillFrontmatter(md)
    expect(fm.hasVendorLockIn).toBe(true)
    expect(fm.lockInReasons).toEqual(['key:accountUuid', 'key:organizationUuid', 'key:oauthToken', 'key:syncedFrom', 'marker:@synced'])
    expect(fm.name).toBe('s')
  })

  it('does not flag lock-in keys that only appear in the body', () => {
    expect(parseSkillFrontmatter('---\nname: x\n---\naccountUuid: 1\n@synced\n').hasVendorLockIn).toBe(false)
  })
})

describe('sanitizeSkillMarkdown', () => {
  const body = '\n# Title\n\naccountUuid: stays in body\n<!-- @synced stays in body -->\n```yaml\n---\noauthToken: x\n---\n```\ntrailing  \n'

  it('strips lock-in lines but keeps every other field and the body byte-for-byte', () => {
    const md = `---\nname: pdf\naccountUuid: 1111\ndescription: "Read PDFs"\norganizationUuid: 2222\nlicense: MIT\noauthToken: tok\nsyncedFrom: claude.ai\n# @synced by vendor\nallowed-tools: [Read]\n---${body}`
    const out = sanitizeSkillMarkdown(md)
    expect(out).toBe(`---\nname: pdf\ndescription: "Read PDFs"\nlicense: MIT\nallowed-tools: [Read]\n---${body}`)
    const fm = parseSkillFrontmatter(out)
    expect(fm).toEqual({ name: 'pdf', description: 'Read PDFs', hasVendorLockIn: false, lockInReasons: [] })
  })

  it('removes nested blocks under a lock-in key without orphaning their children', () => {
    const md = '---\nname: x\nsyncedFrom:\n  vendor: claude\n  at: 2026\n\nmetadata:\n  accountUuid: 1\n  keep: yes\ntags:\n- a\n---\nbody\n'
    expect(sanitizeSkillMarkdown(md)).toBe('---\nname: x\n\nmetadata:\n  keep: yes\ntags:\n- a\n---\nbody\n')
    const seq = '---\nname: x\nsyncedFrom:\n- one\n- two\ndescription: d\n---\n'
    expect(sanitizeSkillMarkdown(seq)).toBe('---\nname: x\ndescription: d\n---\n')
  })

  it('preserves CRLF and BOM', () => {
    const md = '\uFEFF---\r\nname: x\r\noauthToken: t\r\ndescription: d\r\n---\r\nbody\r\n'
    expect(sanitizeSkillMarkdown(md)).toBe('\uFEFF---\r\nname: x\r\ndescription: d\r\n---\r\nbody\r\n')
  })

  it('returns the input unchanged when there is nothing to strip', () => {
    for (const md of ['---\nname: x\n---\nbody', 'no frontmatter accountUuid: 1', '---\naccountUuid: unclosed\n', ''])
      expect(sanitizeSkillMarkdown(md)).toBe(md)
  })

  it('is idempotent', () => {
    const md = '---\nname: x\naccountUuid: 1\n---\nb'
    const once = sanitizeSkillMarkdown(md)
    expect(sanitizeSkillMarkdown(once)).toBe(once)
  })
})

describe('isForbiddenSkillFile / classifySkillFile', () => {
  it('lists the canonical forbidden names', () => {
    expect([...FORBIDDEN_SKILL_FILES]).toEqual(['.env', '.DS_Store', '.wcc-managed-skill.json'])
    for (const f of FORBIDDEN_SKILL_FILES) expect(isForbiddenSkillFile(f)).toBe(true)
  })
  it('allows normal skill content', () => {
    for (const f of ['SKILL.md', 'scripts/run.sh', 'reference/forms.md', 'templates/env.example', 'keys.md', 'a/b/c.py', '.gitignore'])
      expect(classifySkillFile(f)).toBe('ok')
  })
  it('skips OS / marker residue', () => {
    expect(classifySkillFile('.DS_Store')).toBe('skip')
    expect(classifySkillFile('sub/.DS_Store')).toBe('skip')
    expect(classifySkillFile('.wcc-managed-skill.json')).toBe('skip')
  })
  it('flags secrets anywhere in the tree', () => {
    for (const f of ['.env', '.env.local', 'config/.env.production', 'cert.pem', 'tls/server.key', 'id_rsa', '.ssh/id_ed25519', 'ID_RSA', 'sub\\private.KEY'])
      expect(classifySkillFile(f)).toBe('secret')
  })
  it('flags traversal and absolute paths as unsafe', () => {
    for (const f of ['../x', 'a/../../b', '..\\evil', '/etc/passwd', 'C:\\x', '', '.', 'a\0b'])
      expect(classifySkillFile(f)).toBe('unsafe')
    expect(isForbiddenSkillFile('a/../b')).toBe(true)
  })
})

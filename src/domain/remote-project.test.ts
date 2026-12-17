import { describe, expect, it } from 'vitest'
import { normalizeRemote, originUrl, parseVirtualProject, virtualProjectPath } from './remote-project'

describe('normalizeRemote', () => {
  it.each([
    'git@github.com:Tendhearth/wechat-cc.git',
    'github.com:tendhearth/wechat-cc',
    'ssh://git@github.com:22/tendhearth/wechat-cc.git',
    'https://github.com/tendhearth/wechat-cc',
    'https://user:s3cret@github.com/tendhearth/wechat-cc.git/',
    'https://github.com/tendhearth/wechat-cc.git?x=1#y',
  ])('%s is the same repository', url => {
    expect(normalizeRemote(url)).toBe('github.com/tendhearth/wechat-cc')
  })
  it.each(['/srv/git/app.git', '../app', 'file:///srv/app', 'C:\\work\\app', 'C:/work/app', '', 'https://github.com/', 'git@host:../../etc'])(
    '%s is not a shared repository', url => { expect(normalizeRemote(url)).toBeNull() })
})

describe('virtual project path', () => {
  it('round-trips the repository and shows its name last', () => {
    const path = virtualProjectPath({ repo: 'github.com/tendhearth/wechat-cc', folder: 'wt-one' }, 'laptop')
    expect(path.split('/').at(-1)).toBe('wechat-cc')
    expect(parseVirtualProject(path)).toEqual({ repo: 'github.com/tendhearth/wechat-cc', name: 'wechat-cc' })
  })
  it('keeps two same-named folders apart, and two computers apart', () => {
    const a = virtualProjectPath({ folder: 'notes', folderId: 'a1' }, 'laptop')
    expect(a).not.toBe(virtualProjectPath({ folder: 'notes', folderId: 'b2' }, 'laptop'))
    expect(a).not.toBe(virtualProjectPath({ folder: 'notes', folderId: 'a1' }, 'studio'))
    expect(parseVirtualProject(a)).toEqual({ name: 'notes' })
  })
  it.each([
    { repo: '../../etc/passwd', folder: 'x' }, { repo: 'github.com/../../../etc', folder: 'x' }, { repo: '/etc/passwd', folder: 'x' },
    { folder: '../../../etc' }, { folder: '..' }, { folder: 'a/../../b', folderId: '../..' }, { folder: '' },
  ])('never lets a reported name climb out: %j', ref => {
    const path = virtualProjectPath(ref, '../evil')
    expect(path.startsWith('/.cc-computers/at/')).toBe(true)
    expect(path.split('/')).not.toContain('..')
    expect(path.split('/')).toHaveLength(6)
  })
  it('ordinary paths are not virtual', () => {
    expect(parseVirtualProject('/Users/u/app')).toBeNull()
    expect(parseVirtualProject('/.cc-computers-x/repo/a/b')).toBeNull()
  })
})

it('reads only the origin section', () => {
  expect(originUrl('[remote "fork"]\n url = a\n[remote "origin"]\n\turl = git@h:o/r.git\n[branch "x"]\n url = b\n')).toBe('git@h:o/r.git')
  expect(originUrl('[core]\n bare = false\n')).toBeNull()
})

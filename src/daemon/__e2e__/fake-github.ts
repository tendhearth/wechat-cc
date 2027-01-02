/** 替身 gh:主人的一条 PR,检查先红后绿,记下合并时到底跑了什么。 */
export function fakeGithub(pr: { repo: string; number: number; title: string; head: string }) {
  const s = { ci: 'FAILURE' as 'FAILURE' | 'SUCCESS', open: true, merges: [] as string[][] }, created = new Date().toISOString()
  const node = () => ({
    number: pr.number, title: pr.title, url: `https://github.com/${pr.repo}/pull/${pr.number}`, isDraft: false, state: s.open ? 'OPEN' : 'MERGED', author: { login: 'owner' },
    createdAt: created, updatedAt: new Date().toISOString(), headRefOid: pr.head, headRefName: 'feat/x', baseRefName: 'dev',
    mergeable: 'MERGEABLE', mergeStateStatus: s.ci === 'SUCCESS' ? 'CLEAN' : 'BLOCKED', repository: { nameWithOwner: pr.repo, isArchived: false },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: [{ __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: s.ci, startedAt: new Date(Date.now() - 600_000).toISOString(), detailsUrl: null }] } } } }] },
  })
  return Object.assign(s, { exec: async (args: string[]) => {
    if (args[0] === 'pr') { s.merges.push(args); s.open = false; return '' }
    return JSON.stringify({ data: args.some(a => a.includes('repository(owner')) ? { viewer: { login: 'owner' }, repository: { pullRequest: node() } } : { viewer: { pullRequests: { nodes: s.open ? [node()] : [] } } } })
  } })
}

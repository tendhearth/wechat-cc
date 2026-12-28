/**
 * 按块撤回 / 恢复的写动作(2026-10-21)。review 域的一部分,
 * 共用件(落点、门、块缓存)由 review.ts 传进来;这里不碰别的域。
 */
import { createHash } from 'node:crypto'
import type { GitReview, ReviewFile } from '../git-review'
import { locateHunks, switchHunks, type Hunk, type HunkSide } from '../review-hunks'
import type { ServiceCtx } from './ctx'
import { atomicReplace, readCurrentText } from './review-write'

export const MERGED_NOTE = '只改独立工作区,项目里已经合进去的不变'

export interface HunkActionInput { artifactId: string; path: string; hunk: number; hunkSha256: string; action: 'revert' | 'restore' }
export interface HunkActionResult { path: string; hunk: number; state: 'reverted' | 'restored'; unchanged?: true }

/** review.ts 给的共用件。 */
export interface ReviewLineDeps {
  reviewTarget(id: string, artifactId: string): { artifact: { id: string; sha256: string }; review: GitReview }
  markableFile(review: GitReview, path: string): ReviewFile
  hunksOf(artifactSha256: string, file: ReviewFile): Hunk[] | null
  /** 撤回类写动作的门;anyRun = 这件事有 run 就拒(哪怕答复过)。回 {merged} 给事件加一句。 */
  writeGate(id: string, anyRun: boolean): { root: string; merged: boolean }
}

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
const span = (start: number, count: number) => count <= 1 ? `${start}` : `${start}–${start + count - 1}`

export function makeReviewLines(ctx: ServiceCtx, deps: ReviewLineDeps) {
  const { store } = ctx

  /** 按块翻:当前内容 + 块 ⇒ 现在每块在哪一侧(证明「文件 = 快照的 after 翻了几块」)。 */
  function locate(current: string, hunks: Hunk[], afterSha256: string): HunkSide[] | null {
    const allNew = hunks.map(() => 'new' as const)
    return locateHunks(current, hunks, state => { const full = switchHunks(current, hunks, state, allNew); return full !== null && sha(full) === afterSha256 })
  }

  return {
    locate,
    /**
     * 按块撤回 / 恢复(九步)。每一条不过都拒绝;盘上内容无状态判,留痕表从不参与写入。
     */
    revertReviewHunk(id: string, input: HunkActionInput): HunkActionResult {
      if (input.action !== 'revert' && input.action !== 'restore') throw new Error('invalid_request')
      if (typeof input.path !== 'string' || !input.path) throw new Error('invalid_review_reference')
      const fail = 'review_revert_unavailable'
      // 1–2. 落点:可标记、只认 modified 且 diff / 两个 sha 都在
      const { artifact, review } = deps.reviewTarget(id, input.artifactId)
      const file = deps.markableFile(review, input.path)
      if (file.kind !== 'modified' || !file.diff || !file.beforeSha256 || !file.afterSha256) throw new Error(fail)
      // 3. 门:这件事有 run 就拒(磁盘还在变);检查 / 脚本在跑、工作区已删
      const { root, merged } = deps.writeGate(id, true)
      // 4. 块
      const hunks = deps.hunksOf(artifact.sha256, file)
      if (!hunks) throw new Error(fail)
      if (!Number.isInteger(input.hunk) || input.hunk < 0 || input.hunk >= hunks.length) throw new Error('invalid_review_reference')
      const h = input.hunk, hunk = hunks[h]!
      if (hunk.sha256 !== input.hunkSha256) throw new Error('review_hunk_stale')
      // 5. 读盘 + 证明
      const { text: current, mode } = readCurrentText(root, file.path, fail)
      if (current === null) throw new Error('review_file_changed')
      const want: HunkSide = input.action === 'revert' ? 'old' : 'new'
      let next: string | null
      try {
        const state = locate(current, hunks, file.afterSha256)
        if (!state) throw new Error('review_file_changed')
        // 6. 已经是目标 ⇒ 文件不写;留痕照样补一笔(上次写完盘、没来得及记就崩了的那种),同状态的 upsert 不动原行
        if (state[h] === want) {
          store.reviewHunks.set({ taskId: id, artifactSha256: artifact.sha256, path: file.path, hunkIndex: h, hunkSha256: hunk.sha256, state: input.action === 'revert' ? 'reverted' : 'restored' })
          return { path: file.path, hunk: h, state: input.action === 'revert' ? 'reverted' : 'restored', unchanged: true }
        }
        // 7. 翻这一块,再证一遍
        const target = state.map((s, i) => i === h ? want : s)
        next = switchHunks(current, hunks, state, target)
        if (next === null) throw new Error('review_file_changed')
        // 全旧 ⇒ 就该是改动前那份;否则往返翻回全新必须还是 after
        if (target.every(s => s === 'old')) { if (sha(next) !== file.beforeSha256) throw new Error(fail) }
        else { const back = switchHunks(next, hunks, target, hunks.map(() => 'new' as const)); if (back === null || sha(back) !== file.afterSha256) throw new Error(fail) }
      } catch (error) {
        // 超大内容之类的意外 ⇒ 安全失败
        if (error instanceof Error && (error.message === 'review_file_changed' || error.message === fail)) throw error
        throw new Error(fail)
      }
      // 8. 原子写回(原始字节)
      atomicReplace(root, file.path, Buffer.from(next, 'utf8'), mode, fail)
      // 9. 留痕 + 事件
      const state = input.action === 'revert' ? 'reverted' as const : 'restored' as const
      store.reviewHunks.set({ taskId: id, artifactSha256: artifact.sha256, path: file.path, hunkIndex: h, hunkSha256: hunk.sha256, state })
      const where = input.action === 'revert'
        ? (hunk.oldCount ? `原第 ${span(hunk.oldStart, hunk.oldCount)} 行` : `原第 ${hunk.oldStart} 行之后新加的内容`)
        : (hunk.newCount ? `第 ${span(hunk.newStart, hunk.newCount)} 行` : `又删掉原第 ${span(hunk.oldStart, hunk.oldCount)} 行`)
      store.addEvent(id, 'system', `${input.action === 'revert' ? '已撤回' : '已恢复'} ${file.path} 的第 ${h + 1} 块改动(${where})。${merged ? `${MERGED_NOTE}。` : ''}`)
      return { path: file.path, hunk: h, state }
    },
    /** 整文件撤销后:这个文件的每块都记成 reverted。 */
    logAllReverted(id: string, artifactSha256: string, path: string, hunks: Hunk[]) {
      store.atomic(() => { for (const hunk of hunks) store.reviewHunks.set({ taskId: id, artifactSha256, path, hunkIndex: hunk.index, hunkSha256: hunk.sha256, state: 'reverted' }) })
    },
  }
}
export type ReviewLines = ReturnType<typeof makeReviewLines>

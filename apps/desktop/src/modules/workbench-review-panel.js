// @ts-check

/** 任务详情里的「改动」面板(spec §4):按回合列出变更快照,逐文件看 diff、接受、打回。
 * 这里是纯函数 —— 不碰 document,diff 的渲染由调用方递进来(复用 workbench-code-review.js),
 * 转义也由调用方递进来(桌面用 escapeWorkbenchHtml)。 */

/** @typedef {import('../../../../src/features/workbench/review').ReviewTurn} ReviewTurn */
/** @typedef {import('../../../../src/features/workbench/review').ReviewTurnFile} ReviewTurnFile */
/** asLesson:「同时记成这个项目的经验」勾没勾(10-20)。
 * @typedef {{artifactId:string,paths:string[],comment?:string,notice?:string,restartToken?:string,asLesson?:boolean}} ReviewReturnOpen */
/** 打回发出去之后那一句(只在顺手记经验时出现):记上了,或者为什么没记上。
 * @typedef {{artifactId:string,text:string}} ReviewReturnResult */
/** @typedef {import('../../../../src/features/workbench/review-annotations').ReviewHunkView} ReviewHunkView */
/** @typedef {{escapeHtml:(value:unknown)=>string,formatTime:(value:number)=>string,renderDiff:(file:ReviewTurnFile,lines?:import('./workbench-code-review.js').LineView)=>string,compactSummary?:boolean,returnOpen?:ReviewReturnOpen|null,returnResult?:ReviewReturnResult|null,lesson?:boolean,error?:boolean,budget?:{limited:boolean}}} ReviewPanelOptions */

import { splitDiffHunks } from './workbench-code-review.js'

const KIND_LABEL = /** @type {Record<string,string>} */ ({ added: '新增', deleted: '删除', modified: '修改', not_reviewed: '未展开' })
const STATUS_LABEL = /** @type {Record<string,string>} */ ({ complete: '完整', partial: '部分', unavailable: '不可用' })
const MAX_NOTES = 40
const MAX_TEXT = 2000
// 就地展开差异的回合数。再往前的回合照样能接受 / 打回,只是不把 diff 铺进这一页 ——
// 一个跑了十几轮的任务,把每一轮的每个文件都渲出来会把整页压垮。
const INLINE_TURNS = 3
const LESSON_FAIL = /** @type {Record<string,string>} */ ({ no_project: '这件事没有项目，记不了。', too_long: '太长了（最多 200 字）。', full: '这个项目的经验已经满 10 条。', invalid: '经验里不能带尖括号。' })
/** 打回成功后那一句:打回本身总是「已发回」,经验记没记上另说。
 * @param {unknown} lesson 后台回的 {ok:true} | {ok:false,error} */
export function returnLessonText(lesson) {
  const l = /** @type {{ok?:unknown,error?:unknown}|null} */ (lesson && typeof lesson === 'object' ? lesson : null)
  if (l?.ok === true) return '已发回。已记成这个项目的经验。'
  // 一样的已经在了 = 这条经验确实记着(重试时第一次其实已经记上),不当失败说(#458 评审)
  if (l?.error === 'duplicate') return '已发回。这个项目的经验里本来就有这一条。'
  return `已发回。经验没记上：${LESSON_FAIL[String(l?.error ?? '')] ?? '稍后再试一次。'}`
}
const OLDER_TURN = '<p class="wb-review-note">较早的一轮：请在「成果」里打开这份变更记录查看差异。</p>'

/** 未展开的文件没有可判断的差异,接受 / 打回都无从谈起(后台也会拒:review_file_unmarkable)。
 * @param {ReviewTurnFile} file */
const markable = file => file.kind !== 'not_reviewed'

/** @param {ReviewTurn[]|null|undefined} reviews @returns {{turns:number,files:number,accepted:number,returned:number}} */
export function reviewSummary(reviews) {
  let files = 0, accepted = 0, returned = 0
  for (const turn of reviews ?? []) for (const file of turn.files ?? []) {
    files++
    if (file.mark?.mark === 'accepted') accepted++
    else if (file.mark?.mark === 'returned') returned++
  }
  return { turns: reviews?.length ?? 0, files, accepted, returned }
}

/** 整页重画的判据之一:快照内容(sha)、每个文件的当前标记与那句意见。
 * 快照按内容寻址,所以 sha 变了就等于这一轮的 diff 变了。
 * @param {ReviewTurn[]|null|undefined} reviews */
export function reviewsSignature(reviews) {
  return JSON.stringify((reviews ?? []).map(turn => [
    turn.sha256 ?? '', turn.status ?? '',
    // 块的撤回小签变了也要重画;不带块清单 ⇒ 与以前同值
    (turn.files ?? []).map(file => [file.path, file.mark?.mark ?? null, file.mark?.comment ?? '',
      ...(file.hunks ? [file.hunks.map(h => [h.sha256, h.reverted?.at ?? null])] : [])]),
  ]))
}

/** 展开状态要跨重画留住,所以 id 必须稳定又安全:只留快照 sha 的前 8 位十六进制。
 * @param {ReviewTurn} turn @param {number} index */
const turnKey = (turn, index) => (String(turn.sha256 ?? '').match(/[a-f0-9]+/i)?.[0] ?? '').slice(0, 8).toLowerCase() || `t${index}`

/** 一个文件的差异。按块渲染(每块可撤回 / 恢复)只在:就地展开的轮、有 diff、服务端给了块清单、客户端切得对。
 * @param {ReviewTurn} turn @param {ReviewTurnFile} file @param {boolean} inline @param {ReviewPanelOptions} options */
function renderFileDiff(turn, file, inline, options) {
  if (!inline && file.diff) return OLDER_TURN
  if (!file.diff || !Array.isArray(file.hunks) || !file.hunks.length || !splitDiffHunks(file.diff, file.hunks)) return options.renderDiff(file)
  const esc = options.escapeHtml
  const base = ` data-artifact-id="${esc(turn.artifactId)}" data-path="${esc(file.path)}"`
  return options.renderDiff(file, {
    hunks: file.hunks, attrs: base,
    head: (hunk, complete) => {
      const badge = hunk.reverted ? '<span class="wb-review-badge" data-mark="reverted">已撤回</span>' : ''
      if (!complete || file.kind !== 'modified') return badge
      return `${badge}<span class="wb-review-hunk-actions"><button type="button" class="wb-new" data-action="review-hunk" data-hunk-action="${hunk.reverted ? 'restore' : 'revert'}"${base} data-hunk="${hunk.index}" data-hunk-sha="${esc(hunk.sha256)}">${hunk.reverted ? '恢复这一块' : '撤回这一块'}</button></span>`
    },
  })
}

/** @param {ReviewTurn} turn @param {number} round @param {number} index @param {ReviewPanelOptions} options */
export function renderTurn(turn, round, index, options) {
  const inline = index < INLINE_TURNS
  const esc = options.escapeHtml
  const key = turnKey(turn, index)
  const cut = (/** @type {string} */ text) => esc(String(text ?? '').slice(0, MAX_TEXT))
  const notes = (turn.notes ?? []).length ? `<ul class="wb-review-notes">${(turn.notes ?? []).slice(0, MAX_NOTES).map(note => `<li>${cut(note)}</li>`).join('')}</ul>` : ''
  const preexisting = (turn.preexistingPaths ?? []).length ? `<p class="wb-review-note">开始时 Git 已有 ${(turn.preexistingPaths ?? []).length} 处修改，不都是这一轮做的。</p>` : ''
  const files = (turn.files ?? []).map((file, fileIndex) => {
    const mark = file.mark?.mark === 'accepted' || file.mark?.mark === 'returned' ? file.mark : null
    const badge = mark ? `<span class="wb-review-badge" data-mark="${mark.mark}">${mark.mark === 'accepted' ? '已接受' : '已打回'}</span>` : ''
    const comment = mark?.comment ? `<p class="wb-review-note">意见：${cut(mark.comment)}</p>` : ''
    const reason = file.reason ? `<p class="wb-review-note">${cut(file.reason)}</p>` : ''
    const actions = markable(file)
      ? `<div class="wb-review-file-actions"><button type="button" class="wb-new" data-action="review-accept" data-artifact-id="${esc(turn.artifactId)}" data-path="${esc(file.path)}">${mark?.mark === 'accepted' ? '已接受' : '接受'}</button><button type="button" class="wb-new" data-action="review-return" data-artifact-id="${esc(turn.artifactId)}" data-path="${esc(file.path)}">打回</button>${file.diff ? `<button type="button" class="wb-new" data-action="review-revert" data-artifact-id="${esc(turn.artifactId)}" data-path="${esc(file.path)}">撤销改动</button>` : ''}</div>`
      : ''
    return `<div class="wb-review-file-row"><details id="wb-review-${key}-${fileIndex}" class="wb-review-file" data-review-disclosure data-review-file-path="${esc(file.path)}"><summary><span class="wb-review-kind" data-kind="${esc(file.kind)}">${KIND_LABEL[file.kind] ?? esc(file.kind)}</span><span class="wb-review-path">${esc(file.path)}</span>${file.preexisting ? '<small>开始时已有修改</small>' : ''}${file.risk?.length ? `<span class="wb-review-risk">注意 · ${esc(file.risk.join('、'))}</span>` : ''}${badge}</summary>${reason}${renderFileDiff(turn, file, inline, options)}</details>${comment}${actions}</div>`
  }).join('')
  const open = options.returnOpen && options.returnOpen.artifactId === turn.artifactId ? options.returnOpen : null
  const checked = new Set(open?.paths ?? [])
  const choices = (turn.files ?? []).filter(markable)
  const form = open && choices.length
    ? `<form class="wb-review-return-form" data-action="review-return-submit" data-artifact-id="${esc(turn.artifactId)}"><p>选择要打回的文件，并写一句要怎么改。</p>${open.notice ? `<p class="wb-review-note" role="status">${cut(open.notice)}</p>` : ''}<ul class="wb-review-return-paths">${choices.map(file => `<li><label><input type="checkbox" name="paths" value="${esc(file.path)}"${checked.has(file.path) ? ' checked' : ''}><span>${esc(file.path)}</span></label></li>`).join('')}</ul><label class="wb-sr-only" for="wb-review-comment">修改意见</label><textarea id="wb-review-comment" name="comment" rows="3" maxlength="${MAX_TEXT}" placeholder="说明要怎么改…">${esc(open.comment ?? '')}</textarea>${options.lesson ? `<label class="wb-review-return-lesson"><input type="checkbox" name="asLesson"${open.asLesson ? ' checked' : ''}><span>同时记成这个项目的经验</span></label>` : ''}<div class="wb-control-actions"><button type="button" class="wb-new" data-action="review-return-cancel">取消</button><button type="submit" class="wb-btn wb-btn-primary">${open.restartToken ? '带记录重新开始并发回' : '发回'}</button></div></form>`
    : options.returnResult?.artifactId === turn.artifactId ? `<p class="wb-review-note" role="status" data-review-return-result>${cut(options.returnResult.text)}</p>` : ''
  const status = STATUS_LABEL[turn.status] ?? esc(String(turn.status ?? ''))
  const empty = files ? '' : '<p class="wb-review-note">这一轮没有列出可展开的文件。</p>'
  return `<section class="wb-review-turn" data-review-turn="${esc(turn.sha256)}"><header><h4>第 ${round} 轮 · ${esc(options.formatTime(turn.createdAt))} · ${status}</h4></header>${notes}${preexisting}${files}${empty}${form}</section>`
}

/** 新的一轮排在最前面(后台按新→旧给)。没有任何一轮、也没出错时不占地方。
 * @param {ReviewTurn[]|null|undefined} reviews @param {ReviewPanelOptions} options */
export function renderReviewPanel(reviews, options) {
  const list = Array.isArray(reviews) ? reviews : []
  if (!list.length && !options.error) return ''
  const counts = reviewSummary(list)
  const unavailable = options.error ? '<p class="wb-review-note" role="status">改动记录暂时读不到，稍后再看。已有的改动不受影响。</p>' : ''
  const turns = list.map((turn, index) => renderTurn(turn, list.length - index, index, options)).join('')
  // 额度是渲染时才知道有没有用完的,所以这句只能在所有回合都渲完之后问,而且只说一次。
  const limited = options.budget?.limited ? '<p class="wb-review-limit">预览已限量显示，请在「成果」里打开这份变更记录看完整差异。</p>' : ''
  const statistics = `${counts.turns} 轮 · ${counts.files} 个文件 · 已接受 ${counts.accepted} · 已打回 ${counts.returned}`
  // 默认调用保留原来的 HTML;紧凑调用只移入统计,不再套一层展开区。读不到时不把零文件当作结论。
  const summary = options.compactSummary ? (counts.files ? `<small>${counts.files} 个文件</small>` : '') : `<small>${statistics}</small>`
  const statisticsBody = options.compactSummary ? `<p class="wb-review-note">${statistics}</p>` : ''
  return `<details id="wb-review" class="wb-disclosure wb-review" data-review-disclosure><summary><span>改动</span>${summary}</summary>${statisticsBody}${unavailable}${turns}${limited}</details>`
}

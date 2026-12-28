import { expect, it } from 'vitest'
import { codexContextStart, legacyCodexTask } from './codex-input'

const setup = (heading: string) => `${heading}\n\n<INSTRUCTIONS>\n# 协作约定\n先读文档\n</INSTRUCTIONS>\n<environment_context>\n  <cwd>/Users/me/garden</cwd>\n</environment_context>`

it('开头塞进来的说明不算主人的话:标题带不带文件夹都认得', () => {
  for (const heading of ['# AGENTS.md instructions for /Users/me/garden', '# AGENTS.md instructions for C:\\garden', '# AGENTS.md instructions']) {
    expect(codexContextStart(setup(heading))).toBe(true)
    expect(legacyCodexTask(setup(heading))).toBe('')
    expect(legacyCodexTask(`${setup(heading)}\n种西瓜`)).toBe('种西瓜')
  }
})

it('主人自己写到 AGENTS.md 的话原样留着', () => {
  for (const text of ['# AGENTS.md instructions 要不要精简？', '# AGENTS.md instructions\n你看看这份']) expect(legacyCodexTask(text)).toBe(text)
})

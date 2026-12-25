import { readFile } from 'node:fs/promises'

/** channel.log 里 since 以后的行;当前这份不够久就往前读轮转出去的(.1、.2)。读不到的当没有。 */
export async function recentLogLines(file: string, since: number): Promise<string[]> {
  let lines: string[] = []
  for (const part of [file, `${file}.1`, `${file}.2`]) {
    try { lines = [...(await readFile(part, 'utf8')).split('\n'), ...lines] } catch { break }
    if (Date.parse(lines[0]?.slice(0, 24) ?? '') <= since) break
  }
  return lines
}

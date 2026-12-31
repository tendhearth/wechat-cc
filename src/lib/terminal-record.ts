import { closeSync, openSync, readSync } from 'node:fs'
import { basename } from 'node:path'

export const TERMINAL_RECORD_BYTES = 256 * 1024
export const TERMINAL_JUMP_BYTES = 4 * 1024 * 1024
export interface LocalTerminalTranscript { source: 'claude' | 'codex'; path: string }

export function readTerminalBytes(path: string, from: number, to: number): Buffer {
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(to - from)
    let got = 0
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, from + got)
      if (n <= 0) break
      got += n
    }
    return buf.subarray(0, got)
  } finally { closeSync(fd) }
}

/** A saved position only identifies a row in the same session. An older Codex position additionally needs evidence of uninterrupted forward jumps. */
export function makeStoredTerminalRecordReader(sessionId: string, local: LocalTerminalTranscript,
  state: () => { path: string; gen: number; offset: number } | null, read = readTerminalBytes,
  forwardRead?: (older: number, current: number) => boolean,
  /** 一行最多读这么长;带图的行有好几 MB,要图的那条路放宽。 */ recordMax = TERMINAL_RECORD_BYTES) {
  let window: { start: number; bytes: Buffer } | undefined
  let codexSession: boolean | undefined
  const generations = new Map<string, boolean>()
  const recordAt = (offset: number, end: number): Record<string, unknown> | undefined => {
    const start = Math.max(0, offset - 1)
    const skip = offset - start
    let bytes = window && start >= window.start ? window.bytes.subarray(start - window.start) : undefined
    if (!bytes?.length || (bytes.indexOf(10, skip) < 0 && start + bytes.length < end)) {
      // 先读平常那么长,不够一整行再加倍:贴图的行才会走到后面
      for (let size = TERMINAL_RECORD_BYTES; ; size = Math.min(size * 4, recordMax)) {
        bytes = read(local.path, start, Math.min(start + size, end))
        if (bytes.indexOf(10, skip) >= 0 || start + bytes.length >= end || size >= recordMax) break
      }
      window = { start, bytes }
    }
    if (skip && bytes[0] !== 10) return
    const newline = bytes.indexOf(10, skip)
    if (newline < 0 && start + bytes.length !== end) return
    const value: unknown = JSON.parse(bytes.subarray(skip, newline < 0 ? bytes.length : newline).toString('utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  }
  return (key: string): Record<string, unknown> | undefined => {
    const position = /^t:(\d+):(\d+):0$/.exec(key)
    if (!position) return
    const source = state()
    const offset = Number(position[2])
    if (!source || source.path !== local.path || offset >= source.offset) return
    const gen = Number(position[1])
    if (gen !== source.gen) {
      if (local.source !== 'codex' || !forwardRead || !Number.isSafeInteger(gen) || gen > source.gen) return
      const pair = gen + ':' + source.gen
      if (!generations.has(pair)) generations.set(pair, forwardRead(gen, source.gen))
      if (!generations.get(pair)) return
    }
    try {
      if (local.source === 'codex' && codexSession === undefined) {
        const head = recordAt(0, source.offset)
        codexSession = head?.type === 'session_meta' && (head.payload as { id?: unknown } | null)?.id === sessionId
      }
      if (codexSession === false) return
      const record = recordAt(offset, source.offset)
      if (record && local.source === 'claude' && (record.sessionId === undefined
        ? basename(local.path) !== sessionId + '.jsonl' : record.sessionId !== sessionId)) return
      return record
    } catch { return undefined }
  }
}

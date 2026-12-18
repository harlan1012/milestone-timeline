import { readGrok } from './grok'
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { Transcript, type TurnRange } from './parser'

const BLOCK = 512 * 1024
// Recognize compact Codex response envelopes before allocating a string for large tool results.
const OUTPUT = Buffer.from('"type":"response_item","payload":{"type":"function_call_output"')
const TIMESTAMP = Buffer.from('{"timestamp":"')
function consume(parser: Transcript, chunk: Buffer, start: number, end: number, offset: number) {
  if (!parser.links.pending.size && end - start > OUTPUT.length && chunk[start] === 123 && chunk[start + 2] === 116) {
    let pos = start + 1
    if (chunk.compare(TIMESTAMP, 0, TIMESTAMP.length, start, start + TIMESTAMP.length) === 0) {
      pos = chunk.indexOf(34, start + TIMESTAMP.length) + 2
    }
    if (pos > start && pos + OUTPUT.length <= end &&
        chunk.compare(OUTPUT, 0, OUTPUT.length, pos, pos + OUTPUT.length) === 0) return
  }
  parser.line(chunk.toString('utf8', start, end), offset)
}

const MAX_LINE = 1024 * 1024

export interface Cursor {
  agyRoot?: {base:string; dir:string}
  file: string
  identity: string
  offset: number
  modified: number
  tail: Buffer
  partial: Buffer
  skipping: boolean
  parser: Transcript
  prompts?: string[]
}

export function providerRoot(home: string, agent: string) {
  if (/claude/i.test(agent)) return path.join(home, '.claude', 'projects')
  if (/codex/i.test(agent)) return path.join(home, '.codex', 'sessions')
  if (/grok/i.test(agent)) return path.join(home, '.grok', 'agent-host', 'projects')
  return null
}

export async function locate(root: string, id: string, valid: () => boolean, depth = 4): Promise<string | null> {
  if (!/^[a-z0-9_][a-z0-9_.-]{0,159}$/i.test(id) || !valid()) return null
  let entries
  try { entries = await fs.readdir(root, { withFileTypes: true }) } catch { return null }
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const name = entry.name
    if (name === id + '.jsonl' ||
      name.replace(/^rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-/, '') === id + '.jsonl') {
      return path.join(root, name)
    }
  }
  if (depth) for (const entry of entries.reverse()) {
    if (!valid()) break
    if (!entry.isDirectory() || entry.name === 'subagents') continue
    const hit = await locate(path.join(root, entry.name), id, valid, depth - 1)
    if (hit) return hit
  }
  return null
}

// Only publish this candidate after the caller rechecks its request generation.
export async function readDelta(file: string, previous?: Cursor, valid = () => true,
  count?: (bytes: number) => void, range?: TurnRange & { identity: string; prompts?: string[] }, side?: { session:string; id:string }): Promise<Cursor> {
  if (path.basename(file)==='session.sqlite') return readGrok(file,previous,valid,count,range)
  const handle = await fs.open(file, 'r')
  try {
    const st = await handle.stat()
    if (!st.isFile()) throw Error('Not a file')
    const identity = [st.dev, st.ino, st.birthtimeMs].join('/')
    const read = async (target: Buffer, pos: number) => {
      if (!valid()) throw Error('Superseded')
      const { bytesRead } = await handle.read(target, 0, target.length, pos)
      count?.(bytesRead)
      if (bytesRead !== target.length) throw Error('File changed during read')
      return target
    }
    if (range && (identity !== range.identity || st.size < range.end)) throw Error('History replaced')
    const limit = range?.end ?? st.size
    let old = previous
    if (old && (old.file !== file || old.identity !== identity || st.size < old.offset ||
      (st.size === old.offset && st.mtimeMs !== old.modified))) old = undefined
    if (old && old.offset === st.size) return old
    if (old?.tail.length) {
      const probe = await read(Buffer.allocUnsafe(old.tail.length), old.offset - old.tail.length)
      if (!probe.equals(old.tail)) old = undefined
    }
    const state: Cursor = {
      file, identity, modified: st.mtimeMs, offset: old?.offset ?? range?.start ?? 0,
      partial: old?.partial ?? Buffer.alloc(0), skipping: old?.skipping ?? false,
      parser: old?.parser.fork() ?? new Transcript(range?.cumulative, side), tail: old?.tail ?? Buffer.alloc(0)
    }
    const scratch = Buffer.allocUnsafe(Math.min(BLOCK, limit - state.offset))
    const parts: Buffer[] = state.partial.length ? [state.partial] : []
    let length = state.partial.length
    while (state.offset < limit) {
      const chunk = await read(scratch.subarray(0, limit - state.offset), state.offset)
      state.offset += chunk.length
      state.tail = chunk.length >= 96 ? Buffer.from(chunk.subarray(-96)) :
        Buffer.concat([state.tail, chunk]).subarray(-96)
      let start = 0
      while (start < chunk.length) {
        const end = chunk.indexOf(10, start)
        length += (end < 0 ? chunk.length : end) - start
        if (length > MAX_LINE) state.skipping = true
        if (end < 0) {
          if (!state.skipping) parts.push(Buffer.from(chunk.subarray(start)))
          break
        }
        if (!state.skipping) {
          const offset = state.offset - chunk.length + end - length
          if (parts.length) state.parser.line(Buffer.concat([...parts, chunk.subarray(start, end)], length).toString(), offset)
          else consume(state.parser, chunk, start, end, offset)
        }
        parts.length = length = 0
        state.skipping = false
        start = end + 1
      }
    }
    state.partial = !state.skipping && parts.length ? Buffer.concat(parts) : Buffer.alloc(0)
    return state
  } finally { await handle.close() }
}

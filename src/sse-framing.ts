import { StringDecoder } from 'node:string_decoder'

interface SseLine {
  field: string
  wire: string
}

export interface SseFrame {
  event: string
  data?: string
  lines: SseLine[]
  complete: boolean
  heartbeat?: true
}

/** Read whole SSE events. CR, CRLF and LF all produce the same downstream framing. */
export async function* readSseFrames(body: AsyncIterable<Buffer>): AsyncGenerator<SseFrame> {
  const decoder = new StringDecoder('utf8')
  const lineEnd = /\r\n|[\r\n]/g
  let first = true
  let trailingCR = false
  let pending = ''
  let lines: SseLine[] = []
  let data: string[] = []
  let event = ''

  const addLine = (line: string) => {
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '')
    if (field === 'event') event = value
    if (field === 'data') data.push(value)
    if (field === 'data' || field === 'event' || field === 'id' || field === 'retry') lines.push({ field, wire: line })
  }
  const frame = (complete: boolean): SseFrame => ({ event, data: data.length ? data.join('\n') : undefined, lines, complete })

  for await (const chunk of body) {
    let text = decoder.write(chunk)
    if (!text) continue
    if (first) {
      text = text.replace(/^\uFEFF/, '')
      first = false
    }
    if (trailingCR && text.startsWith('\n')) text = text.slice(1)
    trailingCR = text.endsWith('\r')
    let offset = 0
    for (const match of text.matchAll(lineEnd)) {
      const line = pending + text.slice(offset, match.index)
      pending = ''
      offset = match.index + match[0].length
      if (line.startsWith(':')) {
        // Heartbeats can arrive without a blank line. Their text can contain diagnostics.
        yield { event: '', lines: [{ field: '', wire: ': heartbeat' }], complete: true, heartbeat: true }
      } else if (line) {
        addLine(line)
      } else {
        if (lines.length) yield frame(true)
        lines = []
        data = []
        event = ''
      }
    }
    pending += text.slice(offset)
  }
  pending += decoder.end()
  if (pending) addLine(pending)
  // Only callers with an explicit compatibility fallback consume partial frames.
  if (lines.length) yield frame(false)
}

export function writeSseFrame(frame: SseFrame, replacementData?: string): string {
  const lines: string[] = []
  let dataWritten = false
  for (const line of frame.lines) {
    if (line.field === 'data' && replacementData !== undefined) {
      if (!dataWritten) lines.push(`data: ${replacementData}`)
      dataWritten = true
    } else {
      lines.push(line.wire)
    }
  }
  return lines.join('\n') + '\n\n'
}

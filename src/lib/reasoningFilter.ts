// Keep only an incomplete delimiter between deltas. Hidden text never needs
// to be accumulated, even when the provider omits the closing tag.
const markers = ['<think', '<thinking', '</think>', '</thinking>']

export class ReasoningFilter {
  private pending = ''
  private stack: string[] = []
  private opening = false

  get hidden() {
    return this.stack.length > 0
  }

  push(delta: string, done = false): string {
    const output = this.scan(this.pending + delta, !done)
    if (done) {
      this.stack.length = 0
      this.opening = false
    }
    return output
  }

  // Tool-call boundaries delimit complete prose spans, not stream fragments.
  scan(text: string, maySplit = false): string {
    this.pending = ''
    let output = ''
    let cursor = 0
    while (cursor < text.length) {
      if (this.opening) {
        const end = text.indexOf('>', cursor)
        if (end < 0) break
        this.opening = false
        cursor = end + 1
        continue
      }
      const start = text.indexOf('<', cursor)
      if (!this.stack.length) output += text.slice(cursor, start < 0 ? text.length : start)
      if (start < 0) break
      const rest = text.slice(start)
      if (maySplit && rest.length <= 11 && markers.some(marker => marker.startsWith(rest.toLowerCase()))) {
        this.pending = rest
        break
      }
      const tag = /^<(thinking|think)\b/i.exec(rest)
      if (tag) {
        this.stack.push('</' + tag[1].toLowerCase() + '>')
        this.opening = true
        cursor = start + tag[0].length
        continue
      }
      const close = this.stack.at(-1)
      if (close && rest.slice(0, close.length).toLowerCase() === close) {
        this.stack.pop()
        cursor = start + close.length
      } else {
        if (!close) output += '<'
        cursor = start + 1
      }
    }
    return output
  }
}

export function stripHiddenReasoning(text: string) {
  return text.includes('<') ? new ReasoningFilter().push(text, true) : text
}

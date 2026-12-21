import type { MemoryItem } from '../../types'
import { MAX_LONG_TERM_MEMORIES } from './memoryCap.ts'

// Never infer permission to restore a missing ID from an older snapshot.
export function mergeMemoryEdits(
  original: MemoryItem[] | null,
  edits: MemoryItem[] | null,
  latest: MemoryItem[],
  adjacentRevision = false,
): MemoryItem[] | null {
  if (!original || !edits || !latest.length) return null
  const base = new Map(original.map(row => [row.id, row]))
  const local = new Map(edits.map(row => [row.id, row]))
  const merged: MemoryItem[] = []
  let changed = false
  for (const remote of latest) {
    const previous = base.get(remote.id)
    const edit = local.get(remote.id)
    local.delete(remote.id)
    const snapshot = previous && JSON.stringify(remote)
    if (previous && JSON.stringify(previous) === snapshot && JSON.stringify(edit) !== snapshot) {
      changed = true
      if (edit) merged.push(edit)
    } else {
      merged.push(remote)
    }
  }
  // Only a single intervening nonempty write rules out a clear followed by
  // a refill. Missing IDs that existed in the base remain deleted.
  if (adjacentRevision) {
    for (const row of local.values()) {
      if (base.has(row.id) || merged.length >= MAX_LONG_TERM_MEMORIES) continue
      merged.push(row)
      changed = true
    }
  }
  return changed ? merged : null
}

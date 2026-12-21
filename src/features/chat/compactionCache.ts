// History replacement swaps the slot. An in-flight summary can only write
// to the slot it started with, even if the same transcript is imported again.
export let compactionCache: { hash?: string; summary?: string } = {}

export function clearCompactionCache() {
  compactionCache = {}
}

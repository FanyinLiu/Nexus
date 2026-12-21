// A purge invalidates work started against the previous renderer snapshot.
// Keep no deleted IDs or plaintext in the cancellation state.
export let memoryRevision = 0

export function invalidateMemoryWork() {
  memoryRevision++
}

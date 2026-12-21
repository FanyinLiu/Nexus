import type { MemoryItem } from '../../types'
import { clusterMemories, findBestCluster } from './clustering.ts'

export {
  buildSkillDistillationPrompt, formatSkillAsMemory, parseSkillDistillationResponse,
} from '../autonomy/skillDistillation.ts'
export {
  buildReflectionPrompt, extractReflectionsFromMemories, mergeReflections,
  parseReflectionResponse, selectCallbackCandidates,
} from './reflectionGenerator.ts'

// Keep the full population for cluster quality. Only archived rows consume IDs.
export function clusterArchiveCandidates(memories: MemoryItem[], candidates: MemoryItem[]) {
  const clusters = clusterMemories(memories)
  const clusterIdMap = new Map<string, string>()
  const wanted = new Set(candidates.map(item => item.id))
  for (const cluster of clusters) {
    for (const id of cluster.memberIds) {
      if (wanted.has(id)) clusterIdMap.set(id, cluster.id)
    }
  }
  for (const item of candidates) {
    if (clusterIdMap.has(item.id)) continue
    const best = findBestCluster(item, clusters)
    if (best) clusterIdMap.set(item.id, best)
  }
  return { clusterIdMap, count: clusters.length }
}

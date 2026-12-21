/**
 * Semantic clustering for long-term memories.
 *
 * Groups memories into clusters based on content similarity using a lightweight
 * Jaccard + token overlap approach (no embeddings required). Runs during dream
 * cycles to organize memories into coherent topic groups.
 *
 * Algorithm: agglomerative average-linkage clustering with a fixed similarity
 * threshold, operating on token sets for O(n²) comparisons.
 */

import type { MemoryCluster, MemoryItem } from '../../types'

const CLUSTER_SIMILARITY_THRESHOLD = 0.25
const MIN_CLUSTER_SIZE = 2
const MAX_CLUSTERS = 30
/** Cap input to avoid excessive work in agglomerative clustering during dream cycles. */
const MAX_MEMORIES_FOR_CLUSTERING = 500

// ── Tokenization ──────────────────────────────────────────────────────────

function tokenize(text: string): Set<string> {
  const tokens = new Set<string>()
  const normalized = text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ')
  for (const word of normalized.split(/\s+/)) {
    if (word.length >= 2) tokens.add(word)
  }
  return tokens
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0
  let intersection = 0
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a]
  for (const token of smaller) {
    if (larger.has(token)) intersection++
  }
  const union = a.size + b.size - intersection
  return union > 0 ? intersection / union : 0
}

// ── Clustering ────────────────────────────────────────────────────────────

type ClusterNode = {
  memberIndices: number[]
  best: ClusterNode | null
  score: number
}

/**
 * Compute average-linkage similarity between two clusters.
 * Average of all pairwise Jaccard similarities between members.
 */
function averageLinkage(a: ClusterNode, b: ClusterNode, tokenSets: Set<string>[]): number {
  let totalSim = 0
  let pairs = 0
  for (const ai of a.memberIndices) {
    for (const bi of b.memberIndices) {
      totalSim += jaccardSimilarity(tokenSets[ai], tokenSets[bi])
      pairs++
    }
  }
  return pairs > 0 ? totalSim / pairs : 0
}

/**
 * Cluster memories by content similarity.
 * Returns an array of MemoryCluster objects.
 */
export function clusterMemories(memories: MemoryItem[]): MemoryCluster[] {
  if (memories.length < MIN_CLUSTER_SIZE) return []

  // Cap input size to bound background work — keep most recent memories
  const capped = memories.length > MAX_MEMORIES_FOR_CLUSTERING
    ? memories.slice(-MAX_MEMORIES_FOR_CLUSTERING)
    : memories

  // Tokenize all memories
  const tokenSets = capped.map((m) => tokenize(m.content))

  // Initialize each memory as its own cluster
  const nodes: ClusterNode[] = capped.map((_, i) => ({
    memberIndices: [i],
    best: null,
    score: CLUSTER_SIMILARITY_THRESHOLD,
  }))

  // Cache only the best later neighbour per row. After a merge, unchanged
  // pairs keep their scores. Rescan rows whose winning pair disappeared.
  // Iterating in input order preserves the original tie break.
  let left: ClusterNode | undefined
  let right: ClusterNode | undefined
  while (true) {
    let winner: ClusterNode | undefined
    for (let i = 0; i < nodes.length; i++) {
      const row = nodes[i]
      if (!left || row === left || row.best === left || row.best === right) {
        row.best = null
        row.score = CLUSTER_SIMILARITY_THRESHOLD
        for (let j = i + 1; j < nodes.length; j++) {
          const score = averageLinkage(row, nodes[j], tokenSets)
          if (score > row.score) {
            row.score = score
            row.best = nodes[j]
            if (score === 1) break
          }
        }
      } else if (row.memberIndices[0] < left.memberIndices[0]) {
        const score = averageLinkage(row, left, tokenSets)
        if (score > row.score || (score === row.score && row.best && left.memberIndices[0] < row.best.memberIndices[0])) {
          row.score = score
          row.best = left
        }
      }
      if (row.best && (!winner || row.score > winner.score)) winner = row
    }
    if (!winner?.best) break
    left = winner
    right = winner.best
    left.memberIndices.push(...right.memberIndices)
    nodes.splice(nodes.indexOf(right), 1)
  }

  // Filter and build output
  const now = new Date().toISOString()
  const clusters: MemoryCluster[] = []

  for (const node of nodes) {
    if (node.memberIndices.length < MIN_CLUSTER_SIZE) continue

    const members = node.memberIndices.map((i) => capped[i])
    // Pick the longest content as the centroid representative
    const centroid = members.reduce((a, b) => (a.content.length >= b.content.length ? a : b))
    // Build a label from the most common tokens
    const allTokens = new Set<string>()
    for (const i of node.memberIndices) {
      for (const t of tokenSets[i]) allTokens.add(t)
    }
    const label = buildClusterLabel(allTokens)

    clusters.push({
      id: `cluster-${crypto.randomUUID().slice(0, 8)}`,
      label,
      memberIds: members.map((m) => m.id),
      centroidContent: centroid.content.slice(0, 200),
      createdAt: now,
      updatedAt: now,
    })
  }

  // Sort by size descending, limit
  clusters.sort((a, b) => b.memberIds.length - a.memberIds.length)
  return clusters.slice(0, MAX_CLUSTERS)
}

function buildClusterLabel(tokens: Set<string>): string {
  // Return top 3 longest tokens as a rough label
  const sorted = [...tokens].sort((a, b) => b.length - a.length)
  return sorted.slice(0, 3).join(' / ')
}

/**
 * Assign a memory to the best matching existing cluster (if similarity exceeds threshold).
 * Returns the cluster ID or null if no match.
 */
export function findBestCluster(
  memory: MemoryItem,
  clusters: MemoryCluster[],
): string | null {
  if (clusters.length === 0) return null

  const memTokens = tokenize(memory.content)
  let bestClusterId: string | null = null
  let bestSim = CLUSTER_SIMILARITY_THRESHOLD

  for (const cluster of clusters) {
    // Compare against centroid content
    const centroidTokens = tokenize(cluster.centroidContent)
    const sim = jaccardSimilarity(memTokens, centroidTokens)
    if (sim > bestSim) {
      bestSim = sim
      bestClusterId = cluster.id
    }
  }

  return bestClusterId
}

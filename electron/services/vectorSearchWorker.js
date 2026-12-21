/**
 * Rank a transferred row-major matrix. The main process selects compatible
 * dimensions, layers and models and owns the mapping back to memory text.
 */
import { parentPort } from 'node:worker_threads'

const port = /** @type {NonNullable<typeof parentPort>} */ (parentPort)
port.on('message', ({ queryEmbedding, matrix, limit, threshold }) => {
  const width = queryEmbedding.length
  let sum = 0
  for (const value of queryEmbedding) sum += value * value
  const norm = Math.sqrt(sum)
  const results = []
  for (let offset = 0; offset < matrix.length; offset += width) {
    let dot = 0
    let squared = 0
    for (let i = 0; i < width; i++) {
      const value = matrix[offset + i]
      dot += queryEmbedding[i] * value
      squared += value * value
    }
    const denominator = norm * Math.sqrt(squared)
    const score = denominator === 0 ? 0 : dot / denominator
    if (score >= threshold) results.push({ index: offset / width, score })
  }
  results.sort((a, b) => b.score - a.score)
  matrix.fill(0)
  port.postMessage({ results: results.slice(0, limit), matrix }, [matrix.buffer])
})

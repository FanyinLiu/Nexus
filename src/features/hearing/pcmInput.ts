// One microphone graph per recognition session. Normal stop drains accepted
// frames before the provider finishes. Abort releases queued audio immediately
// and prevents late feed results from reporting into the next session.
import { requestVoiceInputStream } from '../voice/runtimeSupport.ts'
import { createLogger } from '../../lib/logger.ts'

const log = createLogger('voice.asr')
const sampleRate = 16_000

type PcmInputOptions = {
  signal?: AbortSignal
  prepare?: (stream: MediaStream) => Promise<void>
  start: () => Promise<unknown>
  feed: (samples: Float32Array, rate: number) => Promise<unknown>
  cancel: () => Promise<unknown>
  onActivity?: (rms: number) => void
  onFailure: (error: unknown) => void
  bufferDuringStart?: boolean
  retainAudio?: boolean
}

export async function openPcmInput(options: PcmInputOptions) {
  const { signal } = options
  signal?.throwIfAborted()
  const { stream } = await requestVoiceInputStream({ preferredSampleRate: sampleRate, purpose: 'stt' })
  let context: AudioContext | undefined
  let processor: ScriptProcessorNode | undefined
  const nodes: AudioNode[] = []
  const pending: Float32Array[] = []
  const recorded: Float32Array[] = []
  let recordedLength = 0
  let ready = false
  let closed = false
  let cancelled = false
  let draining: Promise<void> | undefined

  function close() {
    if (closed) return
    closed = true
    if (processor) processor.onaudioprocess = null
    for (const node of nodes) {
      try { node.disconnect() } catch { log.debug('audio disconnect failed', { errorPresent: true }) }
    }
    stream.getTracks().forEach(track => track.stop())
    void context?.close().catch(() => log.debug('audio context close failed', { errorPresent: true }))
  }

  function abort() {
    if (cancelled) return
    cancelled = true
    close()
    pending.length = recorded.length = recordedLength = 0
    void options.cancel().catch(() => log.debug('recognition abort failed', { errorPresent: true }))
  }

  function snapshot() {
    if (!recordedLength) return null
    const combined = new Float32Array(recordedLength)
    let offset = 0
    for (const chunk of recorded) {
      combined.set(chunk, offset)
      offset += chunk.length
    }
    return combined
  }

  signal?.addEventListener('abort', close, { once: true })
  try {
    signal?.throwIfAborted()
    try { context = new AudioContext({ sampleRate }) } catch { context = new AudioContext() }
    await context.resume().catch(() => log.debug('audio context resume failed', { errorPresent: true }))
    signal?.throwIfAborted()
    const rate = context.sampleRate
    const source = context.createMediaStreamSource(stream)
    processor = context.createScriptProcessor(1024, 1, 1)
    const output = context.createGain()
    nodes.push(source, processor, output)
    output.gain.value = 0
    source.connect(processor)
    processor.connect(output)
    output.connect(context.destination)

    function pump() {
      if (draining || !pending.length) return
      draining = (async () => {
        try {
          let chunk
          while ((chunk = pending.shift())) await options.feed(chunk, rate)
        } catch (error) {
          if (!cancelled) {
            abort()
            options.onFailure(error)
          }
        } finally {
          draining = undefined
        }
      })()
    }

    processor.onaudioprocess = event => {
      if (closed || (!ready && !options.bufferDuringStart)) return
      const data = event.inputBuffer.getChannelData(0)
      if (!data.length) return
      // A stalled provider must not accumulate unbounded microphone data.
      if (ready && pending.length * 1024 >= rate * 10) {
        abort()
        options.onFailure(new Error('Audio input queue timed out'))
        return
      }
      if (ready || pending.length * 1024 < rate * 10) {
        const samples = new Float32Array(data)
        pending.push(samples)
        if (options.retainAudio) {
          recorded.push(samples)
          recordedLength += samples.length
        }
        if (ready) pump()
      }
      let energy = 0
      for (const sample of data) energy += sample * sample
      options.onActivity?.(Math.sqrt(energy / data.length))
    }

    if (options.prepare) await options.prepare(stream)
    signal?.throwIfAborted()
    await options.start()
    if (signal?.aborted) {
      abort()
      signal.throwIfAborted()
    }
    ready = true
    pump()
    return {
      sampleRate: rate, abort, snapshot,
      async stop() {
        if (closed) return false
        close()
        await draining
        return !cancelled
      },
      takeAudio(include = true) {
        const audio = include ? snapshot() : null
        recorded.length = recordedLength = 0
        return audio
      },
    }
  } catch (error) {
    close()
    throw error
  } finally {
    signal?.removeEventListener('abort', close)
  }
}

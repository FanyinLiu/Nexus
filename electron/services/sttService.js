// @ts-nocheck
import { buildTranscriptionRequest } from './sttRequest.js'

import { SPEECH_IPC_ERROR_CODES } from '../../shared/speechErrorCodes.js'
import { performNetworkRequest, readJsonSafe, getVolcengineStatus } from '../net.js'
import { isVolcengineSpeechInputProvider, createSilentWavBase64, synthesizeRemoteTts } from './ttsService.js'
import {
  SPEECH_CONNECTION_MESSAGE,
  buildSpeechConnectionEvidence,
  buildSpeechConnectionResult,
  classifyOpenAiCompatibleSpeechInputProbe,
  classifySpeechOutputProbe,
  classifyVolcengineSpeechInputProbe,
  redactSpeechConnectionText,
} from './speechConnectionProof.js'

const CONNECTION_TEST_TIMEOUT_MS = 12_000

function releaseSpeechOutputResult(result) {
  if (result?.pcmStream && typeof result.pcmStream.destroy === 'function') {
    try {
      result.pcmStream.destroy()
    } catch {
      // silent-catch-ok: stream teardown is best-effort; proof classification has already captured its bytes
    }
  }
}

function extractObservedSpeechInputIdentity(data) {
  return {
    observedModelId: String(
      data?.model
      ?? data?.model_id
      ?? data?.result?.model
      ?? '',
    ).trim() || undefined,
    observedProviderId: String(
      data?.provider
      ?? data?.provider_id
      ?? '',
    ).trim() || undefined,
  }
}

async function runSpeechInputConnectionSmokeTest(payload, baseUrl) {
  const request = buildTranscriptionRequest({
    ...payload,
    audioBase64: createSilentWavBase64(1_200),
    fileName: 'nexus-connection-test.wav',
    mimeType: 'audio/wav',
  }, baseUrl, true)
  if (!request) {
    return buildSpeechConnectionResult({
      ok: false,
      messageKey: SPEECH_CONNECTION_MESSAGE.INPUT_UNSUPPORTED,
      code: 'unknown_connection_error',
    })
  }

  const { endpoint, headers, body } = request
  const response = await performNetworkRequest(endpoint, {
    allowPrivateNetwork: true,
    method: 'POST',
    headers,
    body,
    timeoutMs: CONNECTION_TEST_TIMEOUT_MS,
    timeoutMessage: SPEECH_IPC_ERROR_CODES.STT_TIMEOUT,
  })
  const data = await readJsonSafe(response)
  const observed = extractObservedSpeechInputIdentity(data)

  if (isVolcengineSpeechInputProvider(payload.providerId)) {
    const volcStatus = getVolcengineStatus(response, data)
    const classified = classifyVolcengineSpeechInputProbe({ statusCode: volcStatus.code })
    if (!classified.ok) {
      return buildSpeechConnectionResult({
        ok: false,
        messageKey: classified.messageKey,
        code: classified.code,
        // Safe status code only — never raw provider body as the user message.
        messageParams: classified.providerStatusCode
          ? { statusCode: classified.providerStatusCode }
          : undefined,
        diagnosticDetail: volcStatus.message,
      })
    }

    const evidence = buildSpeechConnectionEvidence({
      kind: 'audio-response',
      providerId: payload.providerId,
      modelId: payload.model,
      observedProviderId: observed.observedProviderId,
      observedModelId: observed.observedModelId,
    })

    return buildSpeechConnectionResult({
      ok: true,
      messageKey: classified.messageKey,
      evidence,
      status: evidence.identityMismatch ? 'error' : 'ready',
    })
  }

  if (!response.ok) {
    const classified = classifyOpenAiCompatibleSpeechInputProbe({
      status: response.status,
      data,
    })

    if (classified.ok) {
      const evidence = buildSpeechConnectionEvidence({
        kind: 'audio-response',
        providerId: payload.providerId,
        modelId: payload.model,
        observedProviderId: observed.observedProviderId,
        observedModelId: observed.observedModelId,
      })
      return buildSpeechConnectionResult({
        ok: true,
        messageKey: classified.messageKey,
        evidence,
        status: evidence.identityMismatch ? 'error' : 'ready',
      })
    }

    // Prefer structured code + key; keep a redacted transport fallback only when
    // the provider did not yield a classifiable envelope.
    const redactedDetail = redactSpeechConnectionText(
      data?.error?.message
      ?? data?.detail?.message
      ?? data?.message
      ?? '',
    )

    return buildSpeechConnectionResult({
      ok: false,
      messageKey: classified.messageKey,
      code: classified.code || 'provider_error',
      messageParams: { status: response.status },
      diagnosticDetail: redactedDetail,
    })
  }

  const classified = classifyOpenAiCompatibleSpeechInputProbe({
    status: response.status,
    data,
  })

  if (!classified.ok) {
    return buildSpeechConnectionResult({
      ok: false,
      messageKey: classified.messageKey,
      code: classified.code || 'invalid_probe_response',
    })
  }

  const evidence = buildSpeechConnectionEvidence({
    kind: 'audio-response',
    providerId: payload.providerId,
    modelId: payload.model,
    observedProviderId: observed.observedProviderId,
    observedModelId: observed.observedModelId,
  })

  return buildSpeechConnectionResult({
    ok: true,
    messageKey: classified.messageKey,
    evidence,
    status: evidence.identityMismatch ? 'error' : 'ready',
  })
}

async function runSpeechOutputConnectionSmokeTest(payload, baseUrl) {
  const result = await synthesizeRemoteTts(
    {
      ...payload,
      baseUrl,
    },
    '你好，这是一次语音接口连通性测试。',
  )

  try {
    return classifySpeechOutputProbe(result, {
      providerId: payload.providerId,
      modelId: payload.model,
      voiceId: payload.voice,
    })
  } finally {
    releaseSpeechOutputResult(result)
  }
}

export {
  runSpeechInputConnectionSmokeTest,
  runSpeechOutputConnectionSmokeTest,
}

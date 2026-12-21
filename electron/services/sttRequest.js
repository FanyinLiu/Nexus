// @ts-check
import { randomUUID } from 'node:crypto'
import { buildMultipartBody, createAudioFileName, normalizeLanguageCode } from '../net.js'
import { mainT } from '../mainMessages.js'
import { withSidecarAuth } from './localServiceSecurity.js'
import { buildAuthorizationHeaders } from './ttsHelpers.js'
import { buildXaiSttMultipartParts } from './xaiSpeech.js'
import {
  isOpenAiCompatibleSpeechInputProvider,
  isVolcengineSpeechInputProvider,
  isXaiSpeechInputProvider,
  isZhipuSpeechInputProvider,
  parseVolcengineSpeechCredentials,
} from './ttsProviders.js'

/**
 * @param {import('../ipc/voicePayloadSchemas.js').AudioTranscriptionPayload} payload
 * @param {string} baseUrl
 * @param {boolean} [probe]
 */
export function buildTranscriptionRequest(payload, baseUrl, probe = false) {
  const { providerId, apiKey, model, language, mimeType, audioBase64 } = payload
  if (isVolcengineSpeechInputProvider(providerId)) {
    const { appId, accessToken } = parseVolcengineSpeechCredentials(apiKey)
    if (!probe && (!appId || !accessToken)) throw new Error(mainT('audio.volcengineInputCredentials'))
    return {
      endpoint: `${baseUrl}/recognize/flash`,
      body: JSON.stringify({
        user: { uid: appId || 'nexus' },
        audio: { data: audioBase64 },
        request: { model_name: model || 'bigmodel' },
      }),
      headers: {
        'Content-Type': 'application/json',
        'X-Api-App-Key': appId,
        'X-Api-Access-Key': accessToken,
        'X-Api-Resource-Id': 'volc.bigasr.auc_turbo',
        'X-Api-Request-Id': randomUUID(),
        'X-Api-Sequence': '-1',
      },
    }
  }

  const eleven = providerId === 'elevenlabs-stt'
  const xai = isXaiSpeechInputProvider(providerId)
  if (!eleven && !xai && !isOpenAiCompatibleSpeechInputProvider(providerId)) return null

  const endpoint = baseUrl + (xai ? '/stt' : eleven ? '/speech-to-text' : '/audio/transcriptions')
  const audioBuffer = Buffer.from(audioBase64, 'base64')
  const fileName = createAudioFileName(payload.fileName, mimeType)
  const parts = xai
    ? buildXaiSttMultipartParts({ audioBuffer, fileName, mimeType, language, model })
    : [{ type: 'file', name: 'file', data: audioBuffer, fileName, mimeType }]

  if (!xai) {
    const openai = providerId === 'openai-stt' || providerId === 'custom-openai-stt'
    const fallback = eleven ? 'scribe_v2' : openai ? 'gpt-transcribe' : 'gpt-4o-mini-transcribe'
    parts.push({ type: 'field', name: eleven ? 'model_id' : 'model', value: model || fallback })
    const code = normalizeLanguageCode(language)
    if (code) parts.push({ type: 'field', name: eleven ? 'language_code' : 'language', value: code })
    if (!probe && isZhipuSpeechInputProvider(providerId) && payload.hotwords) {
      const words = payload.hotwords.split(/[,，\n]/).map(word => word.trim()).filter(Boolean)
      if (words.length) parts.push({ type: 'field', name: 'hotwords', value: JSON.stringify(words) })
    }
  }

  const { body, contentType } = buildMultipartBody(parts)
  const headers = {
    ...buildAuthorizationHeaders(providerId, apiKey),
    'Content-Type': contentType,
    'Content-Length': String(body.length),
  }
  return { endpoint, body, headers: providerId === 'glm-asr-local' ? withSidecarAuth(endpoint, headers) : headers }
}

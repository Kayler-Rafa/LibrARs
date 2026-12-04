import { useState, useRef, useEffect, useCallback } from 'react'
import { normalizeLandmarks, landmarksToVector } from '@/lib/classifier'
import { useGestureStore } from '@/stores/gestureStore'
import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/authStore'
import { TERMO_VERSAO, CONSENT_LABEL } from '@/lib/consent'
import { buildBodyFrame, POSE_RATIO_MIN } from '@/lib/body'
import { buildHand2Frame, HAND2_MIN_PRESENCE } from '@/lib/hands'
import type { Landmark, PoseData, BodyFrame, Hand2Frame, SecondHand, DominantHand } from '@/types'
import type { Handedness } from '@/hooks/useHandTracking'

interface GestureRecorderProps {
  landmarks: Landmark[] | null
  /** Duas mãos: a 2ª mão (não dominante) do quadro; null quando só uma aparece */
  secondHand?: SecondHand | null
  isHandDetected: boolean
  handedness: Handedness | null
  /** Item 2: pose (rosto + ombros) do quadro; null se o rastreador de corpo não está disponível */
  pose?: PoseData | null
}

const MIN_SAMPLES      = 10
const MAX_SAMPLES      = 150
const SAMPLE_INTERVAL_MS = 100
const REP_META         = 3      // meta de repetições por gesto por participante (era 5 na spec; reduzida para a coleta)
const HAND_RATIO_MIN   = 0.8    // rejeita gravação com mão detectada em menos de 80% dos quadros

const ALPHABET    = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')
const COMMON_SIGNS = [
  'OLÁ', 'TCHAU', 'OBRIGADO', 'POR FAVOR', 'SIM', 'NÃO',
  'AJUDA', 'ÁGUA', 'COMER', 'BANHEIRO', 'NOME', 'SURDO',
  'EU', 'VOCÊ', 'NÓS', 'ELE', 'ELA',
  'BOM', 'RUIM', 'FELIZ', 'TRISTE',
  'HOJE', 'AMANHÃ', 'ONTEM',
]

// ── Qualidade da gravação ─────────────────────────────────────────────────────

interface RecordingQuality {
  coverage: number          // 0–1: % do tempo com mão detectada
  poseRatio: number         // 0–1: % dos quadros gravados com rosto e ombros válidos (Item 2)
  hand2Ratio: number        // 0–1: % dos quadros gravados com a 2ª mão (duas mãos)
  handUsed: Handedness | null
  sampleCount: number
}

function qualityLabel(coverage: number): { icon: string; text: string; detail: string; color: string } {
  if (coverage >= 0.9)
    return { icon: '🟢', text: 'Ótima cobertura', detail: 'Mão visível durante toda a gravação.', color: 'text-green-800' }
  if (coverage >= 0.75)
    return { icon: '🟡', text: 'Boa cobertura', detail: 'Mão ficou fora do quadro por alguns instantes — ok para salvar.', color: 'text-yellow-800' }
  if (coverage >= 0.5)
    return { icon: '🟠', text: 'Cobertura regular', detail: 'A mão sumiu do quadro com frequência. Tente centralizar mais a mão na câmera.', color: 'text-amber-800' }
  return { icon: '🔴', text: 'Baixa cobertura', detail: 'A câmera mal detectou a mão. Verifique a iluminação e o enquadramento.', color: 'text-red-800' }
}

function bgForCoverage(coverage: number) {
  if (coverage >= 0.9)  return 'bg-green-50 border-green-200'
  if (coverage >= 0.75) return 'bg-yellow-50 border-yellow-200'
  if (coverage >= 0.5)  return 'bg-amber-50 border-amber-200'
  return 'bg-red-50 border-red-200'
}

// Câmera frontal espelha a imagem — MediaPipe reporta a mão
// do ponto de vista da câmera, então "Left" na câmera frontal = mão direita real.
function handLabel(h: Handedness | null): string {
  if (!h) return '—'
  return h === 'Left' ? 'Direita' : 'Esquerda'
}

// ── Componente ────────────────────────────────────────────────────────────────

export function GestureRecorder({
  landmarks, secondHand = null, isHandDetected, handedness, pose = null,
}: GestureRecorderProps) {
  const [name, setName]               = useState('')
  const [isRecording, setIsRecording] = useState(false)
  const [sampleCount, setSampleCount] = useState(0)
  const [feedback, setFeedback]       = useState<'saved' | 'error' | 'saving' | 'sync-error' | null>(null)
  const [quickTab, setQuickTab]       = useState<'alphabet' | 'signs'>('alphabet')
  const [quality, setQuality]         = useState<RecordingQuality | null>(null)
  const [repCount, setRepCount]       = useState(0)           // gravações já feitas do gesto atual
  const [rejectReason, setRejectReason] = useState<string | null>(null)

  const samplesRef          = useRef<number[][]>([])
  // Item 2: corpo de cada quadro gravado (mesmo índice de samplesRef)
  const bodyRef             = useRef<BodyFrame[]>([])
  // Duas mãos: 2ª mão de cada quadro gravado (null no quadro em que ela não aparece)
  const hand2Ref            = useRef<(Hand2Frame | null)[]>([])
  const lastSampleTimeRef   = useRef(0)
  const recordingStartRef   = useRef(0)
  // Quantos intervalos de 100ms esperávamos ter amostra (= janelas em que a mão deveria estar visível)
  const expectedSlotsRef    = useRef(0)
  const detectedSlotsRef    = useRef(0)
  // Lateralidade dominante durante a gravação
  const handednessCountRef  = useRef<Record<string, number>>({ Left: 0, Right: 0 })

  const addRecording = useGestureStore(s => s.addRecording)

  // ── Consentimento (Item 4) ──────────────────────────────────────────────────
  const { user, token, setAuth } = useAuthStore()
  const hasConsent = !!user?.consent_at
  const [consentChecked, setConsentChecked] = useState(false)
  const [consentSaving, setConsentSaving]   = useState(false)
  const [consentError, setConsentError]     = useState<string | null>(null)

  // Atualiza o status do aceite pelo servidor (a sessão local pode ser antiga
  // ou o aceite pode ter sido dado em outro aparelho)
  useEffect(() => {
    if (!token) return
    let cancelled = false
    api.auth.me()
      .then(me => { if (!cancelled) setAuth(token, me) })
      .catch(() => { /* mantém o que está salvo localmente */ })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token])

  // ── Mão dominante (duas mãos): define qual mão é a principal ────────────────
  const mainHand = user?.mao_dominante ?? null
  const [dominantSaving, setDominantSaving] = useState(false)
  const [dominantError, setDominantError]   = useState<string | null>(null)
  const chooseDominant = useCallback(async (hand: DominantHand) => {
    if (!token) return
    setDominantSaving(true); setDominantError(null)
    try {
      const me = await api.auth.dominantHand(hand)
      setAuth(token, me)
    } catch {
      setDominantError('Não foi possível salvar. Verifique a conexão e tente de novo.')
    } finally {
      setDominantSaving(false)
    }
  }, [token, setAuth])

  const acceptConsent = useCallback(async () => {
    if (!token || !consentChecked) return
    setConsentSaving(true); setConsentError(null)
    try {
      const me = await api.auth.consent(TERMO_VERSAO)
      setAuth(token, me)
    } catch {
      setConsentError('Não foi possível registrar o aceite. Verifique a conexão e tente de novo.')
    } finally {
      setConsentSaving(false)
    }
  }, [token, consentChecked, setAuth])

  // Carrega quantas gravações já existem do gesto selecionado (contador de repetições)
  useEffect(() => {
    const n = name.trim().toUpperCase()
    if (!n) { setRepCount(0); return }
    let cancelled = false
    api.gestures.listRecordings(n)
      .then(recs => { if (!cancelled) setRepCount(recs.length) })
      .catch(() => { if (!cancelled) setRepCount(0) })
    return () => { cancelled = true }
  }, [name])

  useEffect(() => {
    if (!isRecording) return

    const now = performance.now()
    if (now - lastSampleTimeRef.current < SAMPLE_INTERVAL_MS) return
    lastSampleTimeRef.current = now

    // Conta o slot independente de detectar mão ou não
    expectedSlotsRef.current++

    if (!landmarks || landmarks.length !== 21) return
    if (samplesRef.current.length >= MAX_SAMPLES) return

    // Conta slot detectado e registra lateralidade
    detectedSlotsRef.current++
    if (handedness) handednessCountRef.current[handedness]++

    const vector = landmarksToVector(normalizeLandmarks(landmarks))
    samplesRef.current.push(vector)
    bodyRef.current.push(buildBodyFrame(landmarks, pose))
    hand2Ref.current.push(secondHand
      ? buildHand2Frame(landmarks, secondHand.landmarks, pose, secondHand.width, secondHand.height)
      : null)
    setSampleCount(samplesRef.current.length)
    // `pose` e `secondHand` chegam junto com `landmarks` (mesma renderização); o
    // intervalo de 100 ms acima impede amostrar duas vezes o mesmo quadro
  }, [landmarks, secondHand, pose, isRecording, handedness])

  const startRecording = useCallback(() => {
    samplesRef.current       = []
    bodyRef.current          = []
    hand2Ref.current         = []
    expectedSlotsRef.current = 0
    detectedSlotsRef.current = 0
    handednessCountRef.current = { Left: 0, Right: 0 }
    lastSampleTimeRef.current  = 0
    recordingStartRef.current  = performance.now()
    setSampleCount(0)
    setFeedback(null)
    setQuality(null)
    setIsRecording(true)
  }, [])

  const stopRecording = useCallback(() => {
    setIsRecording(false)

    const expected = Math.max(expectedSlotsRef.current, 1)
    const detected = detectedSlotsRef.current
    const coverage = Math.min(detected / expected, 1)

    const { Left, Right } = handednessCountRef.current
    const dominant: Handedness | null =
      Left === 0 && Right === 0 ? null :
      Left > Right ? 'Left' : 'Right'

    const body = bodyRef.current
    const poseRatio = body.length > 0 ? body.filter(b => b.pose_ok).length / body.length : 0
    const h2 = hand2Ref.current
    const hand2Ratio = h2.length > 0 ? h2.filter(h => h !== null).length / h2.length : 0

    setQuality({ coverage, poseRatio, hand2Ratio, handUsed: dominant, sampleCount: samplesRef.current.length })
  }, [])

  const save = useCallback(async () => {
    const trimmed = name.trim()
    const frames = samplesRef.current
    const handRatio = quality?.coverage ?? 0
    const poseRatio = quality?.poseRatio ?? 0

    // Validações do Item 1 (mostram o motivo da rejeição)
    if (!trimmed) {
      setRejectReason('Dê um nome ao gesto antes de salvar.'); setFeedback('error'); return
    }
    if (frames.length < MIN_SAMPLES) {
      setRejectReason(`Gravação muito curta (${frames.length} quadros, mínimo ${MIN_SAMPLES}). Grave por mais tempo.`)
      setFeedback('error'); return
    }
    if (handRatio < HAND_RATIO_MIN) {
      setRejectReason(`Mão detectada em só ${Math.round(handRatio * 100)}% dos quadros (mínimo ${Math.round(HAND_RATIO_MIN * 100)}%). Centralize a mão e regrave.`)
      setFeedback('error'); return
    }
    // Item 2: sem rosto e ombros em pelo menos 80% dos quadros, a gravação não entra
    if (poseRatio < POSE_RATIO_MIN) {
      setRejectReason(
        pose === null
          ? 'Enquadre rosto e ombros. O rastreador de corpo ainda não carregou — aguarde alguns segundos (ou recarregue a página) e regrave.'
          : `Enquadre rosto e ombros. Eles apareceram em só ${Math.round(poseRatio * 100)}% dos quadros (mínimo ${Math.round(POSE_RATIO_MIN * 100)}%). Afaste-se um pouco da câmera e regrave.`
      )
      setFeedback('error'); return
    }

    const captured = [...frames]
    const capturedBody = [...bodyRef.current]
    const capturedHand2 = [...hand2Ref.current]
    setRejectReason(null)
    samplesRef.current = []
    bodyRef.current = []
    hand2Ref.current = []
    setSampleCount(0)
    setQuality(null)
    setFeedback('saving')
    try {
      await addRecording(trimmed, captured, handRatio, capturedBody, poseRatio, capturedHand2, mainHand)
      setRepCount(c => c + 1)              // conta a repetição
      setFeedback('saved')
      setTimeout(() => setFeedback(null), 2500)
      // mantém o gesto selecionado (name) para a próxima repetição
    } catch {
      setFeedback('sync-error')
      setTimeout(() => setFeedback(null), 6000)
    }
  }, [name, quality, pose, mainHand, addRecording])

  const selectQuick = (label: string) => { if (!isRecording) setName(label) }

  const trimmedName = name.trim()
  const progress = Math.min((sampleCount / 40) * 100, 100)
  // Item 4: sem aceite do termo, a gravação fica bloqueada (o servidor também recusa)
  // Duas mãos: sem saber a mão dominante não dá para dizer qual é a principal
  const ready     = hasConsent && !!mainHand
  const canRecord = ready && trimmedName.length > 0 && isHandDetected && !isRecording
  const canSave   = ready && !isRecording && sampleCount >= MIN_SAMPLES && feedback !== 'saving'
  const qualityOk = !!quality && quality.coverage >= HAND_RATIO_MIN && quality.poseRatio >= POSE_RATIO_MIN

  // ── Linha de status da barra de ações: uma mensagem por vez, a mais importante ──
  type Tone = 'neutral' | 'ok' | 'warn' | 'error' | 'rec'
  const status: { tone: Tone; text: string } = (() => {
    if (isRecording)
      return {
        tone: 'rec',
        text: sampleCount >= MAX_SAMPLES
          ? 'Máximo atingido — toque em Parar'
          : `Gravando ${trimmedName} · ${sampleCount} quadros`,
      }
    if (feedback === 'saving') return { tone: 'neutral', text: 'Enviando para o servidor…' }
    if (feedback === 'saved')
      return {
        tone: 'ok',
        text: repCount >= REP_META
          ? `✓ Salvo! Meta de ${REP_META} repetições atingida — escolha outro gesto ou grave mais.`
          : `✓ Salvo! Faça a repetição ${repCount + 1} de ${REP_META}.`,
      }
    if (feedback === 'error') return { tone: 'error', text: rejectReason ?? `Mínimo de ${MIN_SAMPLES} quadros.` }
    if (feedback === 'sync-error') return { tone: 'error', text: '⚠️ Falhou ao enviar ao servidor. Verifique a conexão e salve de novo.' }
    if (!hasConsent) return { tone: 'warn', text: 'Aceite o termo abaixo para liberar a gravação' }
    if (!mainHand) return { tone: 'warn', text: 'Diga abaixo com qual mão você sinaliza' }
    if (!trimmedName) return { tone: 'neutral', text: 'Escolha um gesto abaixo' }
    if (quality)
      return qualityOk
        ? { tone: 'ok', text: '✓ Boa gravação — toque em Salvar' }
        : { tone: 'warn', text: '⚠️ Qualidade baixa — veja os detalhes abaixo e regrave' }
    if (!isHandDetected) return { tone: 'warn', text: '✋ Mostre a mão na câmera' }
    if (pose && !pose.ok) return { tone: 'warn', text: '🧍 Enquadre rosto e ombros' }
    return { tone: 'neutral', text: 'Tudo pronto — toque em Gravar e faça o sinal' }
  })()

  const toneClass: Record<Tone, string> = {
    neutral: 'text-gray-600',
    ok: 'text-green-700',
    warn: 'text-amber-700',
    error: 'text-red-600',
    rec: 'text-red-600 font-semibold',
  }

  return (
    <>
      {/* ── Barra de ações ────────────────────────────────────────────────────
          No celular fica fixa no rodapé, para os botões e o aviso ficarem à mão
          enquanto a pessoa olha a câmera. No computador vira um cartão normal. */}
      <div
        className="fixed inset-x-0 bottom-0 z-40 border-t border-gray-200 bg-white/95 backdrop-blur-sm shadow-[0_-4px_16px_rgba(0,0,0,0.08)] px-4 pt-2.5 pb-[calc(0.75rem+env(safe-area-inset-bottom))] md:static md:z-auto md:rounded-xl md:border md:shadow-none md:bg-white md:p-4"
        aria-label="Controles de gravação"
      >
        <div className="max-w-2xl mx-auto flex flex-col gap-2">
          <div className="flex items-start justify-between gap-3 min-h-[1.25rem]">
            <p className={`text-xs sm:text-sm leading-snug ${toneClass[status.tone]}`} role="status" aria-live="polite">
              {status.tone === 'rec' && (
                <span className="inline-block w-2 h-2 rounded-full bg-red-500 animate-pulse mr-1.5 align-middle" />
              )}
              {status.text}
            </p>

            {/* Contador de repetições (Item 1) */}
            {trimmedName && !isRecording && (
              <div className="flex items-center gap-1.5 shrink-0" title={`Repetições de ${trimmedName}`}>
                <span className="text-xs font-bold text-[#1B3A6B] max-w-[7rem] truncate">{trimmedName}</span>
                <span className="text-xs text-gray-500">{Math.min(repCount, 99)}/{REP_META}</span>
                <span className="flex gap-0.5">
                  {Array.from({ length: REP_META }).map((_, i) => (
                    <span
                      key={i}
                      className={`w-2 h-2 rounded-full ${i < repCount ? 'bg-[#2E75B6]' : 'bg-gray-200'}`}
                    />
                  ))}
                </span>
              </div>
            )}
          </div>

          {isRecording && (
            <div className="w-full h-1.5 bg-gray-200 rounded-full overflow-hidden">
              <div
                className="h-full bg-red-500 transition-all duration-100"
                style={{ width: `${progress}%` }}
                role="progressbar"
                aria-valuenow={sampleCount}
                aria-valuemax={40}
              />
            </div>
          )}

          <div className="flex gap-2">
            {!isRecording ? (
              <button
                onClick={startRecording}
                disabled={!canRecord}
                className="flex-[3] h-12 bg-red-500 text-white rounded-xl text-base font-semibold hover:bg-red-600 active:scale-[0.98] disabled:opacity-40 disabled:cursor-not-allowed transition"
              >
                ● {quality ? 'Gravar de novo' : 'Gravar'}
              </button>
            ) : (
              <button
                onClick={stopRecording}
                className="flex-[3] h-12 bg-gray-800 text-white rounded-xl text-base font-semibold hover:bg-gray-900 active:scale-[0.98] transition"
              >
                ■ Parar
              </button>
            )}

            <button
              onClick={save}
              disabled={!canSave}
              className={`flex-[2] h-12 rounded-xl text-base font-semibold active:scale-[0.98] disabled:opacity-40 disabled:cursor-not-allowed transition ${
                canSave && qualityOk
                  ? 'bg-[#2E75B6] text-white hover:bg-[#1B3A6B] ring-2 ring-offset-2 ring-[#2E75B6]/40'
                  : 'bg-[#2E75B6] text-white hover:bg-[#1B3A6B]'
              }`}
            >
              Salvar
            </button>
          </div>
        </div>
      </div>

      {/* ── Escolha do gesto + detalhes ─────────────────────────────────────── */}
      <div className="bg-white rounded-xl border border-gray-200 p-4 sm:p-5 flex flex-col gap-4">
        <h2 className="font-semibold text-gray-800 text-base">Qual gesto você vai gravar?</h2>

        {/* Consentimento (Item 4): bloqueia a gravação até o aceite */}
        {!hasConsent && (
          <div className="bg-blue-50 border border-blue-200 rounded-xl p-4 flex flex-col gap-3">
            <p className="text-sm font-semibold text-[#1B3A6B]">Antes de gravar, precisamos do seu aceite</p>
            <label className="flex items-start gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={consentChecked}
                onChange={e => setConsentChecked(e.target.checked)}
                className="mt-0.5 w-5 h-5 shrink-0 accent-[#2E75B6]"
              />
              <span className="text-sm text-gray-700">
                {CONSENT_LABEL}{' '}
                <a href="/termo" target="_blank" rel="noopener noreferrer" className="text-[#2E75B6] underline font-medium">
                  Ler o termo completo
                </a>
              </span>
            </label>
            {consentError && <p className="text-xs text-red-600">{consentError}</p>}
            <button
              onClick={acceptConsent}
              disabled={!consentChecked || consentSaving}
              className="bg-[#2E75B6] text-white rounded-lg py-2.5 text-sm font-semibold hover:bg-[#1B3A6B] disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              {consentSaving ? 'Registrando…' : 'Confirmar e liberar a gravação'}
            </button>
          </div>
        )}

        {/* Duas mãos: mão dominante (uma vez por participante) */}
        {hasConsent && !mainHand && (
          <div className="bg-blue-50 border border-blue-200 rounded-xl p-4 flex flex-col gap-3">
            <div>
              <p className="text-sm font-semibold text-[#1B3A6B]">Com qual mão você mais sinaliza?</p>
              <p className="text-xs text-gray-600 mt-0.5">
                É a sua mão principal. Nos sinais com as duas mãos, ela é a que mais se mexe.
              </p>
            </div>
            <div className="flex gap-2">
              {([['direita', 'Direita', 'destro'], ['esquerda', 'Esquerda', 'canhoto']] as const).map(([value, label, hint]) => (
                <button
                  key={value}
                  onClick={() => chooseDominant(value)}
                  disabled={dominantSaving}
                  className="flex-1 h-12 rounded-xl border border-[#2E75B6] bg-white text-[#1B3A6B] font-semibold hover:bg-[#2E75B6] hover:text-white disabled:opacity-40 transition-colors"
                >
                  {label} <span className="font-normal text-xs opacity-80">({hint})</span>
                </button>
              ))}
            </div>
            {dominantError && <p className="text-xs text-red-600">{dominantError}</p>}
          </div>
        )}

        {/* Seleção rápida */}
        <div>
          <div className="flex gap-1 mb-3 bg-gray-100 p-1 rounded-lg">
            {(['alphabet', 'signs'] as const).map(tab => (
              <button
                key={tab}
                onClick={() => setQuickTab(tab)}
                className={`flex-1 py-2 text-sm font-semibold rounded-md transition-colors ${
                  quickTab === tab ? 'bg-white shadow text-[#1B3A6B]' : 'text-gray-500'
                }`}
              >
                {tab === 'alphabet' ? 'Alfabeto' : 'Palavras'}
              </button>
            ))}
          </div>

          {quickTab === 'alphabet' ? (
            <div className="grid grid-cols-7 sm:grid-cols-9 gap-1.5">
              {ALPHABET.map(letter => (
                <button
                  key={letter}
                  onClick={() => selectQuick(letter)}
                  disabled={isRecording}
                  aria-pressed={name === letter}
                  className={`h-11 rounded-lg text-base font-bold border transition-colors disabled:opacity-40 ${
                    name === letter
                      ? 'bg-[#2E75B6] text-white border-[#2E75B6]'
                      : 'bg-gray-50 text-gray-700 border-gray-200 hover:border-[#2E75B6] hover:text-[#2E75B6]'
                  }`}
                >
                  {letter}
                </button>
              ))}
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              {COMMON_SIGNS.map(sign => (
                <button
                  key={sign}
                  onClick={() => selectQuick(sign)}
                  disabled={isRecording}
                  aria-pressed={name === sign}
                  className={`h-10 px-3 rounded-lg text-sm font-semibold border transition-colors disabled:opacity-40 ${
                    name === sign
                      ? 'bg-[#2E75B6] text-white border-[#2E75B6]'
                      : 'bg-gray-50 text-gray-700 border-gray-200 hover:border-[#2E75B6] hover:text-[#2E75B6]'
                  }`}
                >
                  {sign}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Nome manual */}
        <div>
          <label htmlFor="gesture-name" className="block text-sm font-medium text-gray-700 mb-1.5">
            Ou digite outro nome
          </label>
          <input
            id="gesture-name"
            type="text"
            value={name}
            onChange={e => setName(e.target.value.toUpperCase())}
            onKeyDown={e => e.key === 'Enter' && canRecord && startRecording()}
            placeholder="Ex.: CASA"
            disabled={isRecording}
            maxLength={30}
            enterKeyHint="done"
            autoCapitalize="characters"
            // text-base no celular: abaixo de 16px o iPhone dá zoom ao focar o campo
            className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-base sm:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-gray-50 uppercase placeholder:normal-case"
            aria-label="Nome do gesto a gravar"
          />
        </div>

        {/* Detalhes da qualidade da última gravação */}
        {quality && !isRecording && feedback !== 'saved' && (() => {
          const lbl = qualityLabel(quality.coverage)
          return (
            <div className={`rounded-xl border p-4 ${bgForCoverage(quality.coverage)}`}>
              <div className="flex items-center gap-2 mb-1">
                <span className="text-base">{lbl.icon}</span>
                <span className={`text-sm font-bold ${lbl.color}`}>{lbl.text}</span>
                <span className="text-xs text-gray-400 ml-auto">
                  mão em {Math.round(quality.coverage * 100)}%
                </span>
              </div>
              <p className={`text-xs leading-relaxed ${lbl.color} opacity-90 mb-3`}>{lbl.detail}</p>

              {/* Enquadramento do corpo (Item 2) */}
              <div className={`flex items-start gap-2 text-xs rounded-lg px-3 py-2 mb-2 ${
                quality.poseRatio >= POSE_RATIO_MIN ? 'text-gray-600 bg-white/60' : 'text-red-700 bg-red-50 border border-red-200'
              }`}>
                <span>🧍</span>
                <span>
                  Rosto e ombros em <strong>{Math.round(quality.poseRatio * 100)}%</strong> dos quadros
                  {quality.poseRatio < POSE_RATIO_MIN && ` — mínimo ${Math.round(POSE_RATIO_MIN * 100)}%. Afaste um pouco o celular e regrave.`}
                </span>
              </div>

              {/* Uma ou duas mãos */}
              <div className="flex items-start gap-2 text-xs text-gray-600 bg-white/60 rounded-lg px-3 py-2">
                <span>{quality.hand2Ratio >= HAND2_MIN_PRESENCE ? '🙌' : '✋'}</span>
                <span>
                  {quality.hand2Ratio >= HAND2_MIN_PRESENCE ? (
                    <>
                      <strong>Duas mãos</strong> — a segunda apareceu em{' '}
                      {Math.round(quality.hand2Ratio * 100)}% dos quadros
                    </>
                  ) : (
                    <>
                      <strong>Uma mão</strong> ({handLabel(quality.handUsed)})
                      {quality.hand2Ratio > 0 && (
                        <span className="text-gray-500">
                          {' '}— a segunda apareceu em só {Math.round(quality.hand2Ratio * 100)}%.
                          Se o sinal usa as duas mãos, enquadre as duas e regrave.
                        </span>
                      )}
                    </>
                  )}
                </span>
              </div>
            </div>
          )
        })()}
      </div>
    </>
  )
}

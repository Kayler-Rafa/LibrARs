import { useState, useCallback, useMemo, useEffect } from 'react'
import { CameraFeed } from '@/components/camera/CameraFeed'
import { ARDisplay } from '@/components/camera/ARDisplay'
import { EvaluationPanel, type EvalSetup } from '@/components/evaluation/EvaluationPanel'
import { useGestureClassifier } from '@/hooks/useGestureClassifier'
import { useGestureStore, datasetToEntries } from '@/stores/gestureStore'
import { api } from '@/lib/api'
import { Link } from 'react-router-dom'
import type { Landmark, PoseData, SecondHand, GestureEntry } from '@/types'
import type { Handedness } from '@/hooks/useHandTracking'

export default function Translate() {
  const [landmarks, setLandmarks] = useState<Landmark[] | null>(null)
  const [pose, setPose] = useState<PoseData | null>(null)
  // Duas mãos: a 2ª mão (não dominante) também entra no classificador
  const [secondHand, setSecondHand] = useState<SecondHand | null>(null)
  const gestureCount = useGestureStore(s => s.gestures.length + s.collectiveGestures.length)
  const ownGestures = useGestureStore(s => s.gestures)
  const collectiveGestures = useGestureStore(s => s.collectiveGestures)

  // ── Modo avaliação: base SEM as gravações do participante avaliado ──────────
  // (sinalizante fora do treino, como na linha de base). Enquanto carrega, a
  // biblioteca fica vazia: nunca avalia alguém contra as próprias gravações.
  const [evalSetup, setEvalSetup] = useState<EvalSetup | null>(null)
  const [evalLib, setEvalLib] = useState<
    { forId: string; gestures: GestureEntry[] | null; state: 'ready' | 'error' } | null
  >(null)
  const evalId = evalSetup?.participantId ?? null
  useEffect(() => {
    if (!evalId) return
    let cancelled = false
    api.gestures.collectiveDataset(evalId)
      .then(d => { if (!cancelled) setEvalLib({ forId: evalId, gestures: datasetToEntries(d), state: 'ready' }) })
      .catch(() => { if (!cancelled) setEvalLib({ forId: evalId, gestures: null, state: 'error' }) })
    return () => { cancelled = true }
  }, [evalId])
  const libForId = evalId && evalLib?.forId === evalId ? evalLib : null
  const gesturesOverride = useMemo<GestureEntry[] | null>(
    () => (evalId ? libForId?.gestures ?? [] : null),
    [evalId, libForId]
  )
  const activeGestures = useMemo(
    () => gesturesOverride ?? [...ownGestures, ...collectiveGestures],
    [gesturesOverride, ownGestures, collectiveGestures]
  )
  const bodyAvailable = useMemo(
    () => activeGestures.some(g =>
      g.samplesBody?.some(b => b !== null) || g.temporalBody?.some(b => b !== null)),
    [activeGestures]
  )

  // Vocabulário reconhecível (nomes distintos) — usado pelo modo avaliação
  const vocabulary = useMemo(
    () => Array.from(new Set(activeGestures.map(g => g.name)))
      .sort((a, b) => a.localeCompare(b)),
    [activeGestures]
  )
  const evalOptions = useMemo(
    () => ({ gesturesOverride, shapeOnly: evalSetup?.config === 'A' }),
    [gesturesOverride, evalSetup?.config]
  )

  const handleLandmarks = useCallback(
    (lms: Landmark[] | null, _detected: boolean, _hand: Handedness | null, ps: PoseData | null,
     second: SecondHand | null) => {
      setLandmarks(lms)
      setPose(ps)
      setSecondHand(second)
    },
    []
  )

  const {
    currentGesture, confidence, isDetecting, history, currentPhrase,
    bodyActive, bodyWeight, poseOkRatio, poseWarning,
  } = useGestureClassifier(landmarks, pose, secondHand, evalOptions)

  return (
    <div className="max-w-2xl mx-auto px-4 py-6 flex flex-col gap-6">
      <div className="text-center">
        <h1 className="text-2xl font-bold text-gray-900 mb-1">Tradução em Tempo Real</h1>
        <p className="text-sm text-gray-500">
          Posicione seu gesto de Libras em frente à câmera
        </p>
      </div>

      {/* Aviso: sem gestos cadastrados */}
      {gestureCount === 0 && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 text-sm text-amber-800 text-center">
          Nenhum gesto cadastrado ainda.{' '}
          <Link to="/treinar" className="font-semibold underline hover:text-amber-900">
            Vá para Treinar
          </Link>{' '}
          para gravar seu primeiro gesto.
        </div>
      )}

      {/* Câmera com overlay AR */}
      <CameraFeed onLandmarks={handleLandmarks}>
        <ARDisplay
          gesture={currentGesture}
          confidence={confidence}
          isDetecting={isDetecting}
        />
      </CameraFeed>

      {/* Item 2: sem rosto e ombros o classificador perde a referência corporal */}
      {poseWarning && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 text-sm text-amber-800 text-center" role="status">
          🧍 <strong>Enquadre rosto e ombros</strong> — afaste-se um pouco da câmera para o reconhecimento usar a posição da mão no corpo.
        </div>
      )}

      {/* Modo avaliação (Item 4): registra cada tentativa — gesto pedido × reconhecido */}
      <EvaluationPanel
        history={history}
        confidence={confidence}
        vocabulary={vocabulary}
        config={bodyActive ? 'B' : 'A'}
        bodyWeight={bodyActive ? bodyWeight : null}
        poseOkRatio={poseOkRatio}
        onSessionChange={setEvalSetup}
        bodyAvailable={bodyAvailable}
        library={evalId
          ? { state: libForId?.state ?? 'loading', signs: vocabulary.length }
          : null}
      />

      {/* Modo frase */}
      {currentPhrase && (
        <div className="bg-gray-900 rounded-xl px-5 py-4 text-center">
          <p className="text-xs text-gray-400 mb-1 uppercase tracking-wider">Frase detectada</p>
          <p className="text-white text-xl font-bold tracking-wide">{currentPhrase}</p>
        </div>
      )}

      {/* Histórico */}
      {history.length > 0 && (
        <div className="flex flex-col gap-2">
          <h2 className="text-sm font-semibold text-gray-600 uppercase tracking-wider">
            Histórico
          </h2>
          <ul className="flex flex-col gap-1" aria-label="Histórico de traduções">
            {history.map((item, i) => (
              <li
                key={i}
                className="flex items-center justify-between bg-white border border-gray-100 rounded-lg px-3 py-2"
              >
                <span className="font-medium text-gray-800 text-sm">{item.gesture}</span>
                <span className="text-xs text-gray-400 font-mono">{item.timestamp}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {gestureCount > 0 && history.length === 0 && (
        <p className="text-center text-xs text-gray-400">
          {gestureCount} gesto{gestureCount !== 1 ? 's' : ''} cadastrado
          {gestureCount !== 1 ? 's' : ''} — faça um gesto para traduzir
        </p>
      )}
    </div>
  )
}

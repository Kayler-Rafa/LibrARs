import { useEffect, useRef, useState, useCallback } from 'react'
import type { Results } from '@/types/mediapipe'
import { getHandsInstance, sendFrame, handsReady } from '@/lib/mediapipe'
import { initPose, poseReady, detectPose } from '@/lib/pose'
import { assignHands, DEFAULT_DOMINANT } from '@/lib/hands'
import { useAuthStore } from '@/stores/authStore'
import type { Landmark, PoseData, SecondHand, DominantHand } from '@/types'

// Item 2: a pose roda a cada 2 quadros processados; o último resultado é reaproveitado
const POSE_EVERY_N_FRAMES = 2

export type Handedness = 'Left' | 'Right'

export interface UseHandTrackingReturn {
  /** Mão principal (a dominante quando as duas aparecem; a única quando só uma aparece) */
  landmarks: Landmark[] | null
  /** Segunda mão (não dominante) + tamanho do vídeo; null quando só uma mão aparece */
  secondHand: SecondHand | null
  handedness: Handedness | null
  isHandDetected: boolean
  isModelReady: boolean
  fps: number
  /** Pose do quadro (rosto + ombros). null enquanto o rastreador de corpo não está disponível. */
  pose: PoseData | null
}

export function useHandTracking(
  videoRef: React.RefObject<HTMLVideoElement | null>,
  isVideoReady: boolean
): UseHandTrackingReturn {
  const animFrameRef = useRef<number>(0)
  const processingRef = useRef(false)
  const lastFpsTimeRef = useRef(performance.now())
  const frameCountRef = useRef(0)
  const frameIndexRef = useRef(0)
  const poseRef = useRef<PoseData | null>(null)

  // Mão dominante do perfil (destro → direita). Ref: o callback do MediaPipe é registrado uma vez.
  const dominant = useAuthStore(s => s.user?.mao_dominante) ?? DEFAULT_DOMINANT
  const dominantRef = useRef<DominantHand>(dominant)
  useEffect(() => { dominantRef.current = dominant }, [dominant])

  const [landmarks, setLandmarks]     = useState<Landmark[] | null>(null)
  const [secondHand, setSecondHand]   = useState<SecondHand | null>(null)
  const [handedness, setHandedness]   = useState<Handedness | null>(null)
  const [isHandDetected, setIsHandDetected] = useState(false)
  const [isModelReady, setIsModelReady]     = useState(false)
  const [fps, setFps] = useState(0)
  const [pose, setPose] = useState<PoseData | null>(null)

  // Página em que a câmera foi aberta. Ao trocar de tela pelo menu, o React Router
  // muda a URL na hora, mas monta a nova tela como transição (baixa prioridade).
  // Com a câmera atualizando o estado a cada quadro, a transição nunca terminava:
  // a URL mudava e a tela não. Por isso, assim que a URL sai desta página, o
  // rastreador para de publicar e deixa a troca de tela acontecer.
  const mountPathRef = useRef(window.location.pathname)

  useEffect(() => {
    let cancelled = false
    mountPathRef.current = window.location.pathname

    const onResults = (results: Results) => {
      if (cancelled) return
      processingRef.current = false
      if (window.location.pathname !== mountPathRef.current) return

      const { main, mainLabel, second } = assignHands(
        (results.multiHandLandmarks ?? []) as Landmark[][],
        (results.multiHandedness ?? []).map(h => h?.label),
        dominantRef.current
      )
      if (main) {
        setLandmarks(main)
        setIsHandDetected(true)
        setHandedness(mainLabel)
      } else {
        setLandmarks(null)
        setHandedness(null)
        setIsHandDetected(false)
      }
      const video = videoRef.current
      setSecondHand(second
        ? { landmarks: second, width: video?.videoWidth ?? 0, height: video?.videoHeight ?? 0 }
        : null)
      // Publica a pose junto com a mão (mesma renderização). Se a pose não rodou
      // neste quadro, o objeto é o mesmo e o React não renderiza de novo.
      setPose(poseRef.current)

      frameCountRef.current++
      const now = performance.now()
      if (now - lastFpsTimeRef.current >= 1000) {
        setFps(frameCountRef.current)
        frameCountRef.current = 0
        lastFpsTimeRef.current = now
      }
    }

    const handsLoaded = getHandsInstance(onResults)
    handsLoaded.then(() => {
      if (!cancelled) setIsModelReady(true)
    })
    // A pose só carrega DEPOIS do rastreador de mãos (ver lib/pose.ts: as duas
    // bibliotecas disputam uma variável global). Se falhar, o app segue só com a mão.
    void initPose(handsLoaded)

    return () => {
      cancelled = true
      cancelAnimationFrame(animFrameRef.current)
      // Não fecha o singleton — apenas para o loop deste mount
    }
    // videoRef é um ref estável
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const detect = useCallback(async () => {
    if (window.location.pathname !== mountPathRef.current) return   // saiu da página: para o laço (a nova tela abre a câmera de novo)
    const video = videoRef.current

    if (video && !processingRef.current && video.readyState >= 2 && handsReady()) {
      processingRef.current = true
      // Pose antes da mão, para os dois resultados chegarem juntos ao onResults
      if (poseReady() && frameIndexRef.current++ % POSE_EVERY_N_FRAMES === 0) {
        poseRef.current = detectPose(video)
      }
      await sendFrame(video)
    }

    animFrameRef.current = requestAnimationFrame(detect)
  }, [videoRef])

  useEffect(() => {
    if (!isVideoReady || !isModelReady) return
    lastFpsTimeRef.current = performance.now()
    animFrameRef.current = requestAnimationFrame(detect)
    return () => cancelAnimationFrame(animFrameRef.current)
  }, [isVideoReady, isModelReady, detect])

  return { landmarks, secondHand, handedness, isHandDetected, isModelReady, fps, pose }
}

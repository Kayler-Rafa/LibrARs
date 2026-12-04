import { useState, useCallback } from 'react'
import { CameraFeed } from '@/components/camera/CameraFeed'
import { GestureRecorder } from '@/components/gestures/GestureRecorder'
import { GestureLibrary } from '@/components/gestures/GestureLibrary'
import type { Landmark, PoseData, SecondHand } from '@/types'
import type { Handedness } from '@/hooks/useHandTracking'

export default function Train() {
  const [landmarks, setLandmarks]     = useState<Landmark[] | null>(null)
  const [isHandDetected, setIsHandDetected] = useState(false)
  const [handedness, setHandedness]   = useState<Handedness | null>(null)
  const [pose, setPose]               = useState<PoseData | null>(null)
  const [secondHand, setSecondHand]   = useState<SecondHand | null>(null)

  const handleLandmarks = useCallback(
    (lms: Landmark[] | null, detected: boolean, hnd: Handedness | null, ps: PoseData | null,
     second: SecondHand | null) => {
      setLandmarks(lms)
      setIsHandDetected(detected)
      setHandedness(hnd)
      setPose(ps)
      setSecondHand(second)
    },
    []
  )

  return (
    // pb-40 no celular: espaço para a barra de gravação fixa no rodapé
    <div className="max-w-2xl mx-auto px-4 pt-4 pb-40 md:py-6 flex flex-col gap-4 md:gap-6">
      <div className="text-center">
        <h1 className="text-xl md:text-2xl font-bold text-gray-900 md:mb-1">Treinar Gestos</h1>
        <p className="hidden md:block text-sm text-gray-500">
          Grave gestos de Libras para o classificador aprender
        </p>
      </div>

      <CameraFeed onLandmarks={handleLandmarks} maxHeightPct={52} />

      <GestureRecorder
        landmarks={landmarks} secondHand={secondHand}
        isHandDetected={isHandDetected} handedness={handedness} pose={pose}
      />

      <GestureLibrary />
    </div>
  )
}

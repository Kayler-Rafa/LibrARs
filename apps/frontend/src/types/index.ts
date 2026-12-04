export interface Landmark {
  x: number
  y: number
  z: number
}

// ── Referência corporal (Item 2) ──────────────────────────────────────────────

export interface PosePoint {
  x: number   // normalizado 0–1 pela largura do vídeo (como os pontos da mão)
  y: number   // normalizado 0–1 pela altura do vídeo
}

/** Resultado do rastreador de pose para um quadro. */
export interface PoseData {
  /** 7 pontos: nariz, olho esq., olho dir., boca esq., boca dir., ombro esq., ombro dir. — null sem pessoa */
  points: PosePoint[] | null
  /** pose válida: nariz e os dois ombros com visibilidade ≥ 0,5 */
  ok: boolean
  width: number    // largura do vídeo em pixels
  height: number   // altura do vídeo em pixels
}

/** O que é guardado por quadro em `body` (alinhado ao quadro de mesmo índice em `frames`). */
export interface BodyFrame {
  pose: number[][] | null      // 7 pontos (x, y) em pixels
  hand: number[][]             // pulso, ponta do indicador e centro da palma (x, y) em pixels
  features: number[] | null    // 10 features de corpo; null sem pose válida
  pose_ok: boolean
  size: [number, number]       // largura e altura do vídeo
}

// ── Duas mãos ─────────────────────────────────────────────────────────────────

/** Mão dominante do participante — vira a mão principal. */
export type DominantHand = 'direita' | 'esquerda'

/** A segunda mão (não dominante) num quadro, com o tamanho do vídeo (para as contas em pixels). */
export interface SecondHand {
  landmarks: Landmark[]
  width: number
  height: number
}

/**
 * Segunda mão de uma amostra / vetor temporal. Três estados:
 *   null (no array)          → desconhecido: gravação anterior às duas mãos
 *   { vec: null }            → gravação de UMA mão
 *   { vec: [...], body }     → gravação de DUAS mãos
 */
export interface Hand2Entry {
  vec: number[] | null       // 69 por quadro / 276 temporal
  body: number[] | null      // 10 por quadro / 40 temporal; null sem pose
}

/** O que é guardado por quadro em `hand2` (alinhado a `frames`); null no quadro sem 2ª mão. */
export interface Hand2Frame {
  landmarks: number[][]      // 21 pontos (x, y, z) brutos do MediaPipe
  vector: number[]           // 63 forma + 6 posição relativa à mão principal
  features: number[] | null  // 10 features de corpo da 2ª mão; null sem pose
}

export interface GestureEntry {
  id: string
  name: string
  samples: number[][]          // vetores 63-dim comprimidos (fallback estático)
  temporalVectors?: number[][] // vetores 252-dim por gravação (classificação temporal)
  samplesBody?: (number[] | null)[]   // corpo (10) de cada amostra de `samples`; null = sem pose
  temporalBody?: (number[] | null)[]  // corpo temporal (40) de cada vetor de `temporalVectors`
  samplesHand2?: (Hand2Entry | null)[]   // 2ª mão de cada amostra de `samples`
  temporalHand2?: (Hand2Entry | null)[]  // 2ª mão temporal de cada vetor de `temporalVectors`
  sampleCount: number
  createdAt: string
  updatedAt: string
  isPublic?: boolean
  syncStatus?: 'synced' | 'syncing' | 'error'
}

export interface ClassificationResult {
  name: string
  confidence: number
  dist: number
  usedBody?: boolean   // o vizinho mais próximo foi comparado com forma + corpo
  usedHand2?: boolean  // o vizinho mais próximo foi comparado também pela 2ª mão
}

export interface SpeechState {
  transcript: string
  interimText: string
  isListening: boolean
  error: string | null
}

export type SyncStatus = 'local' | 'synced' | 'syncing' | 'error'

import type { Landmark, GestureEntry, ClassificationResult, Hand2Entry } from '@/types'

const POSE_DIM = 63
const TEMPORAL_DIM = 252 // POSE_DIM × 4

// ── Normalização de landmarks ─────────────────────────────────────────────────

export function normalizeLandmarks(landmarks: Landmark[]): Landmark[] {
  const wrist = landmarks[0]
  const middleMCP = landmarks[9]

  const scale =
    Math.sqrt(
      (middleMCP.x - wrist.x) ** 2 +
        (middleMCP.y - wrist.y) ** 2 +
        (middleMCP.z - wrist.z) ** 2
    ) || 1

  return landmarks.map(lm => ({
    x: (lm.x - wrist.x) / scale,
    y: (lm.y - wrist.y) / scale,
    z: (lm.z - wrist.z) / scale,
  }))
}

export function landmarksToVector(landmarks: Landmark[]): number[] {
  return landmarks.flatMap(lm => [lm.x, lm.y, lm.z])
}

// ── Distância euclidiana ──────────────────────────────────────────────────────

// O eixo z do MediaPipe é estimado por depth e varia muito entre pessoas/dispositivos.
// Nos vetores de 63-dim (x,y,z intercalados) e 252-dim (4 blocos de 63), o z está
// em todo índice i onde i%3===2. Peso 0.5 reduz o impacto do z sem quebrar os dados gravados.
function euclidean(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length)
  let sum = 0
  for (let i = 0; i < len; i++) {
    const d = (a[i] - b[i]) ** 2
    sum += (i % 3 === 2) ? d * 0.25 : d  // z com peso √0.25 = 0.5
  }
  return Math.sqrt(sum)
}

// ── Extração de features temporais ───────────────────────────────────────────

/**
 * Converte um buffer de N frames (cada 63-dim) em um vetor temporal de 252 dims:
 *   mean_pose (63)     — forma média da mão durante o gesto
 *   std_pose (63)      — variância por dimensão (≈0 em sinais estáticos)
 *   mean_velocity (63) — direção média do movimento frame a frame
 *   displacement (63)  — deslocamento líquido (último − primeiro frame)
 *
 * Funciona para sinais estáticos (velocidade≈0) e dinâmicos (velocidade>0),
 * permitindo um único KNN reconhecer ambos os tipos.
 */
export function extractTemporalFeatures(buffer: number[][]): number[] {
  const N = buffer.length
  if (N === 0) return new Array(TEMPORAL_DIM).fill(0)

  const meanPose = new Array(POSE_DIM).fill(0)
  for (const frame of buffer)
    for (let i = 0; i < POSE_DIM; i++) meanPose[i] += frame[i] / N

  const stdPose = new Array(POSE_DIM).fill(0)
  for (const frame of buffer)
    for (let i = 0; i < POSE_DIM; i++) stdPose[i] += (frame[i] - meanPose[i]) ** 2 / N
  for (let i = 0; i < POSE_DIM; i++) stdPose[i] = Math.sqrt(stdPose[i])

  const meanVelocity = new Array(POSE_DIM).fill(0)
  if (N >= 2) {
    for (let f = 1; f < N; f++)
      for (let i = 0; i < POSE_DIM; i++)
        meanVelocity[i] += (buffer[f][i] - buffer[f - 1][i]) / (N - 1)
  }

  const displacement = buffer[N - 1].map((v, i) => v - buffer[0][i])

  return [...meanPose, ...stdPose, ...meanVelocity, ...displacement]
}

// ── Votação KNN com pesos por distância inversa ───────────────────────────────

/**
 * Aplica votação ponderada por 1/(d² + ε) sobre os k vizinhos mais próximos.
 * Retorna { winner, confidence, runnerUpConf, avgWinnerDist } ou null se vazio.
 *
 * Usar peso inverso ao quadrado (em vez de voto simples) faz com que vizinhos
 * muito próximos dominem: um vizinho a d=0.1 vale ~100× mais que um a d=1.0.
 * Isso elimina falsos positivos causados por classe rival com muitos vizinhos
 * distantes superando uma classe com poucos vizinhos muito próximos.
 */
function inverseDistanceVote(
  neighbors: { dist: number; name: string }[],
  k: number
): { winner: string; confidence: number; runnerUpConf: number; avgWinnerDist: number } | null {
  if (neighbors.length === 0) return null

  const kNearest = neighbors.slice(0, k)
  const weights: Record<string, number> = {}

  for (const n of kNearest) {
    const w = 1.0 / (n.dist ** 2 + 1e-6)
    weights[n.name] = (weights[n.name] ?? 0) + w
  }

  const total = Object.values(weights).reduce((a, b) => a + b, 0)
  const sorted = Object.entries(weights).sort((a, b) => b[1] - a[1])

  const winner = sorted[0][0]
  const confidence = sorted[0][1] / total
  const runnerUpConf = sorted[1] ? sorted[1][1] / total : 0

  const winnerNeighbors = kNearest.filter(n => n.name === winner)
  const avgWinnerDist = winnerNeighbors.reduce((s, n) => s + n.dist, 0) / winnerNeighbors.length

  return { winner, confidence, runnerUpConf, avgWinnerDist }
}

// ── Distância com referência corporal (Item 2) ───────────────────────────────

/**
 * Limiares de distância máxima.
 * `shape` são os valores calibrados para a forma da mão (não mudam).
 * `body` é a folga extra (em larguras de ombro) aceita quando o par é comparado
 * também pelo corpo: limite = √(shape² + w·body²). São valores PROVISÓRIOS — a
 * especificação pede recalibrar com os dados da coleta.
 */
const DIST_STATIC   = { shape: 1.2, body: 1.0, hand2: 1.4 }   // z-damped: 1.2 equivale a ~1.5 sem amortecimento
const DIST_TEMPORAL = { shape: 3.5, body: 1.5, hand2: 4.5 }   // amplo o suficiente para variação entre pessoas

type Limits = typeof DIST_STATIC

/**
 * Duas mãos: quando um lado tem a 2ª mão e o outro não (sinal de uma mão × de
 * duas), soma-se à distância uma penalidade de HAND2_MISMATCH × limite de forma.
 * Com 0,75 o par só passa no limite se a forma da mão principal for muito
 * parecida (< 66% do limite). PROVISÓRIO — recalibrar com a coleta, como `body`.
 */
export const HAND2_MISMATCH = 0.75

function plainEuclideanSq(a: number[], b: number[]): number {
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += (a[i] - b[i]) ** 2
  return sum
}

/**
 * D = √(Dforma² + w·Dcorpo²).
 * Quando um dos dois lados não tem corpo válido (ou w = 0), usa só a forma.
 */
export function combinedDistance(
  shapeDist: number,
  bodyA: number[] | null | undefined,
  bodyB: number[] | null | undefined,
  w: number
): { dist: number; usedBody: boolean } {
  if (w <= 0 || !bodyA || !bodyB || bodyA.length !== bodyB.length)
    return { dist: shapeDist, usedBody: false }
  return { dist: Math.sqrt(shapeDist ** 2 + w * plainEuclideanSq(bodyA, bodyB)), usedBody: true }
}

// Distância da 2ª mão: a parte de forma (63 por bloco) amortece o z como a mão
// principal; a posição relativa (6 por bloco) não tem z. Serve para o vetor por
// quadro (69) e para o temporal (4 blocos de 69 = 276).
const H2_BLOCK = 69, H2_SHAPE = 63
function hand2Euclidean(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length)
  let sum = 0
  for (let i = 0; i < len; i++) {
    const j = i % H2_BLOCK
    const d = (a[i] - b[i]) ** 2
    sum += (j < H2_SHAPE && j % 3 === 2) ? d * 0.25 : d
  }
  return Math.sqrt(sum)
}

/** O que a consulta traz além da forma da mão principal. */
export interface QueryExtras {
  body?: number[] | null
  /** 2ª mão da consulta; null/ausente = não comparar pela 2ª mão */
  hand2?: Hand2Entry | null
}

/**
 * Distância completa de um vizinho e o limite que vale para ele:
 *   D² = Dforma² + [Dmão2² | penalidade] + w·(Dcorpo² + Dcorpo_mão2²)
 * Cada termo só entra quando os dois lados têm o dado:
 *   - corpo: os dois com pose válida (Item 2);
 *   - 2ª mão: os dois "sabem" da 2ª mão (gravação nova). Se só um tem a 2ª mão,
 *     entra a penalidade; se nenhum tem, nada muda; gravação antiga (null) = só a principal.
 * O limite cresce com os termos usados (a penalidade não aumenta o limite).
 */
export function neighborDistance(
  shapeDist: number,
  q: QueryExtras,
  sBody: number[] | null | undefined,
  sHand2: Hand2Entry | null | undefined,
  w: number,
  limits: Limits,
  shapeLimit = limits.shape
): { dist: number; limit: number; usedBody: boolean; usedHand2: boolean } {
  let d2 = shapeDist ** 2
  let lim2 = shapeLimit ** 2
  let bodyTerms = 0
  let usedHand2 = false

  const b = combinedDistance(0, q.body, sBody, w)
  if (b.usedBody) { d2 += b.dist ** 2; bodyTerms++ }

  const qh = q.hand2, sh = sHand2
  if (qh && sh) {
    if (qh.vec && sh.vec && qh.vec.length === sh.vec.length) {
      d2 += hand2Euclidean(qh.vec, sh.vec) ** 2
      lim2 += limits.hand2 ** 2
      usedHand2 = true
      const b2 = combinedDistance(0, qh.body, sh.body, w)
      if (b2.usedBody) { d2 += b2.dist ** 2; bodyTerms++ }
    } else if (!!qh.vec !== !!sh.vec) {
      d2 += (HAND2_MISMATCH * shapeLimit) ** 2
    }
  }

  lim2 += w * limits.body ** 2 * bodyTerms
  return { dist: Math.sqrt(d2), limit: Math.sqrt(lim2), usedBody: bodyTerms > 0, usedHand2 }
}

interface Neighbor { dist: number; limit: number; name: string; usedBody: boolean; usedHand2: boolean }

export interface KnnOptions {
  k?: number
  confidenceThreshold?: number
  distThreshold?: number     // limite para a distância de forma
  marginThreshold?: number   // gap mínimo entre 1º e 2º colocado — rejeita casos ambíguos
  bodyWeight?: number        // w; 0 = só forma (configuração A)
}

function decide(
  neighbors: Neighbor[],
  opts: KnnOptions
): ClassificationResult | null {
  const { k = 5, confidenceThreshold = 0.6, marginThreshold = 0.15 } = opts

  if (neighbors.length === 0) return null
  neighbors.sort((a, b) => a.dist - b.dist)

  const nearest = neighbors[0]
  if (nearest.dist > nearest.limit) return null

  const result = inverseDistanceVote(neighbors, k)
  if (!result) return null

  const { winner, confidence, runnerUpConf, avgWinnerDist } = result
  if (confidence < confidenceThreshold) return null
  if (confidence - runnerUpConf < marginThreshold) return null

  return {
    name: winner, confidence, dist: avgWinnerDist,
    usedBody: nearest.usedBody, usedHand2: nearest.usedHand2,
  }
}

// ── Classificador KNN estático (frame único, fallback) ────────────────────────

/**
 * @param body  features de corpo (10) do quadro atual — null/ausente = só forma
 * @param hand2 2ª mão do quadro ({vec: 69 | null, body}) — null/ausente = ignora a 2ª mão
 */
export function knnClassify(
  vector: number[],
  gestures: GestureEntry[],
  opts: KnnOptions = {},
  body?: number[] | null,
  hand2?: Hand2Entry | null
): ClassificationResult | null {
  if (gestures.length === 0) return null
  const w = opts.bodyWeight ?? 0
  const shapeLimit = opts.distThreshold ?? DIST_STATIC.shape

  const neighbors: Neighbor[] = []
  for (const gesture of gestures)
    gesture.samples.forEach((sample, i) => {
      if (sample.length !== vector.length) return  // ignora amostras de formato incompatível
      const d = neighborDistance(
        euclidean(vector, sample), { body, hand2 },
        gesture.samplesBody?.[i], gesture.samplesHand2?.[i], w, DIST_STATIC, shapeLimit
      )
      neighbors.push({ ...d, name: gesture.name })
    })

  return decide(neighbors, opts)
}

// ── Classificador KNN temporal (buffer de frames) ─────────────────────────────

/**
 * Classifica um buffer de N frames contra a biblioteca usando features temporais (252-dim).
 * Usa apenas gestos que têm `temporalVectors`. Retorna null se nenhum gesto qualificar.
 *
 * @param bodyTemporalVec vetor temporal do corpo (40) do mesmo buffer — null/ausente = só forma
 * @param hand2Temporal   2ª mão do mesmo buffer ({vec: 276 | null, body: 40 | null}) — null = ignora
 */
export function temporalKnnClassify(
  buffer: number[][],
  gestures: GestureEntry[],
  opts: KnnOptions = {},
  bodyTemporalVec?: number[] | null,
  hand2Temporal?: Hand2Entry | null
): ClassificationResult | null {
  const withTemporal = gestures.filter(g => g.temporalVectors && g.temporalVectors.length > 0)
  if (withTemporal.length === 0) return null
  const w = opts.bodyWeight ?? 0
  const shapeLimit = opts.distThreshold ?? DIST_TEMPORAL.shape

  const query = extractTemporalFeatures(buffer)
  const neighbors: Neighbor[] = []

  for (const gesture of withTemporal)
    gesture.temporalVectors!.forEach((tvec, i) => {
      if (tvec.length !== query.length) return  // ignora vetores gravados com formato anterior
      const d = neighborDistance(
        euclidean(query, tvec), { body: bodyTemporalVec, hand2: hand2Temporal },
        gesture.temporalBody?.[i], gesture.temporalHand2?.[i], w, DIST_TEMPORAL, shapeLimit
      )
      neighbors.push({ ...d, name: gesture.name })
    })

  // nenhum vetor compatível → null (o chamador cai no KNN estático)
  return decide(neighbors, opts)
}

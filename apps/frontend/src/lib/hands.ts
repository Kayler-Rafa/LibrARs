import type { Landmark, PoseData, DominantHand, Hand2Entry, Hand2Frame } from '@/types'
import { normalizeLandmarks, landmarksToVector } from './classifier'
import { computeBodyFeatures, bodyTemporal } from './body'

/**
 * Duas mãos.
 *
 * A mão PRINCIPAL (a dominante: destro → direita, canhoto → esquerda) continua
 * nos vetores de sempre (63 por quadro, 252 temporal) — formato congelado.
 * A SEGUNDA mão entra como bloco opcional:
 *
 *   por quadro (69) = forma da 2ª mão (63, normalizada pelo próprio pulso,
 *                     igual à principal)
 *                   + posição da 2ª mão em relação à palma da principal (6):
 *                     pulso, centro da palma e ponta do indicador, em
 *                     "comprimentos de mão" (pulso → base do dedo médio)
 *   corpo (10)      = as 10 features de corpo do Item 2 aplicadas à 2ª mão
 *
 * O movimento fica nos 4 blocos temporais (média, desvio, velocidade,
 * deslocamento): da 2ª mão em relação à principal e em relação ao corpo.
 */

export const HAND2_SHAPE_DIM = 63
export const HAND2_REL_DIM = 6
export const HAND2_DIM = HAND2_SHAPE_DIM + HAND2_REL_DIM   // 69
export const HAND2_TEMPORAL_DIM = HAND2_DIM * 4             // 276
/** Fração mínima de quadros com a 2ª mão para a janela/gravação contar como "duas mãos" (igual ao servidor). */
export const HAND2_MIN_PRESENCE = 0.5

export const DEFAULT_DOMINANT: DominantHand = 'direita'

const WRIST = 0, MIDDLE_MCP = 9, INDEX_TIP = 8
const PALM = [0, 5, 9, 13, 17]

type Pt = [number, number]
const round = (v: number, d: number) => { const f = 10 ** d; return Math.round(v * f) / f }

/**
 * Rótulo do MediaPipe → mão da pessoa.
 * O MediaPipe supõe imagem espelhada (selfie); o app manda o quadro da câmera
 * SEM espelhar (o espelho é só CSS), então os rótulos vêm trocados:
 * "Left" = mão direita da pessoa.
 */
export function personSide(label: string | undefined | null): DominantHand | null {
  if (label === 'Left') return 'direita'
  if (label === 'Right') return 'esquerda'
  return null
}

export interface AssignedHands {
  main: Landmark[] | null
  mainLabel: 'Left' | 'Right' | null
  second: Landmark[] | null
}

/**
 * Decide qual mão é a principal.
 *  - Nenhuma mão: tudo null.
 *  - Uma mão: ela é a principal (como antes das duas mãos — sinais de uma mão
 *    funcionam com qualquer mão, e as gravações antigas continuam comparáveis).
 *  - Duas mãos: a principal é a do lado dominante. Se o MediaPipe der o mesmo
 *    rótulo às duas (acontece), decide pela posição: na imagem sem espelho a
 *    mão direita da pessoa fica à esquerda (x menor).
 */
export function assignHands(
  hands: Landmark[][],
  labels: (string | undefined)[],
  dominant: DominantHand = DEFAULT_DOMINANT
): AssignedHands {
  const valid = hands
    .map((h, i) => ({ h, label: labels[i] }))
    .filter(x => x.h && x.h.length === 21)
  const asLabel = (l: string | undefined) => (l === 'Left' || l === 'Right') ? l : null

  if (valid.length === 0) return { main: null, mainLabel: null, second: null }
  if (valid.length === 1) return { main: valid[0].h, mainLabel: asLabel(valid[0].label), second: null }

  const [a, b] = valid
  const sa = personSide(a.label), sb = personSide(b.label)
  let mainIsA: boolean
  if (sa && sb && sa !== sb) {
    mainIsA = sa === dominant
  } else {
    const aIsRight = a.h[WRIST].x <= b.h[WRIST].x   // direita da pessoa = x menor
    mainIsA = dominant === 'direita' ? aIsRight : !aIsRight
  }
  const main = mainIsA ? a : b
  const second = mainIsA ? b : a
  // Rótulo coerente com a decisão (o da principal pode ter vindo repetido)
  const mainLabel = dominant === 'direita' ? 'Left' : 'Right'
  return { main: main.h, mainLabel, second: second.h }
}

function palmCenter(h: Landmark[], w: number, hgt: number): Pt {
  const c: Pt = [0, 0]
  for (const i of PALM) { c[0] += h[i].x * w / PALM.length; c[1] += h[i].y * hgt / PALM.length }
  return c
}

/** Comprimento da mão em pixels (pulso → base do dedo médio, com profundidade). */
function handLength(h: Landmark[], w: number, hgt: number): number {
  return Math.hypot(
    (h[MIDDLE_MCP].x - h[WRIST].x) * w,
    (h[MIDDLE_MCP].y - h[WRIST].y) * hgt,
    (h[MIDDLE_MCP].z - h[WRIST].z) * w,   // z do MediaPipe está na escala da largura
  )
}

/**
 * Vetor de 69 valores da 2ª mão num quadro: forma (63) + posição em relação à
 * palma da mão principal (6). null se faltar alguma das mãos.
 */
export function computeHand2Vector(
  main: Landmark[] | null,
  second: Landmark[] | null,
  width: number,
  height: number
): number[] | null {
  if (!main || !second || main.length !== 21 || second.length !== 21) return null
  const w = width > 0 ? width : 1
  const h = height > 0 ? height : 1
  const L = (handLength(main, w, h) + handLength(second, w, h)) / 2
  if (!(L > 1e-6)) return null

  const origin = palmCenter(main, w, h)
  const rel = (p: Pt): Pt => [(p[0] - origin[0]) / L, (p[1] - origin[1]) / L]
  const px = (i: number): Pt => [second[i].x * w, second[i].y * h]

  return [
    ...landmarksToVector(normalizeLandmarks(second)),
    ...rel(px(WRIST)),
    ...rel(palmCenter(second, w, h)),
    ...rel(px(INDEX_TIP)),
  ]
}

/** Registro da 2ª mão de um quadro para guardar com a gravação (null sem 2ª mão). */
export function buildHand2Frame(
  main: Landmark[] | null,
  second: Landmark[] | null,
  pose: PoseData | null,
  width: number,
  height: number
): Hand2Frame | null {
  const vector = computeHand2Vector(main, second, width, height)
  if (!vector || !second) return null
  const features = computeBodyFeatures(second, pose)
  return {
    landmarks: second.map(p => [round(p.x, 5), round(p.y, 5), round(p.z, 5)]),
    vector: vector.map(v => round(v, 5)),
    features: features ? features.map(v => round(v, 5)) : null,
  }
}

/** Os 4 blocos temporais (média, desvio, velocidade média, deslocamento). */
function fourBlocks(rows: number[][]): number[] {
  const N = rows.length
  const D = rows[0].length
  const mean = new Array(D).fill(0)
  for (const r of rows) for (let i = 0; i < D; i++) mean[i] += r[i] / N
  const std = new Array(D).fill(0)
  for (const r of rows) for (let i = 0; i < D; i++) std[i] += (r[i] - mean[i]) ** 2 / N
  for (let i = 0; i < D; i++) std[i] = Math.sqrt(std[i])
  const vel = new Array(D).fill(0)
  if (N >= 2)
    for (let k = 1; k < N; k++)
      for (let i = 0; i < D; i++) vel[i] += (rows[k][i] - rows[k - 1][i]) / (N - 1)
  const disp = rows[N - 1].map((v, i) => v - rows[0][i])
  return [...mean, ...std, ...vel, ...disp]
}

/** Fração dos quadros com a 2ª mão. */
export function hand2Presence(vecs: (number[] | null)[]): number {
  if (vecs.length === 0) return 0
  return vecs.filter(v => v !== null).length / vecs.length
}

/**
 * 2ª mão de uma janela de quadros, no formato do k-NN temporal:
 * { vec: 276 | null (menos da metade dos quadros com 2ª mão), body: 40 | null }.
 * Mesma conta do servidor (ml/hands.py → hand2_temporal).
 */
export function hand2Temporal(
  vecs: (number[] | null)[],
  bodyFeats: (number[] | null)[] = []
): Hand2Entry {
  const present = vecs.map((v, i) => ({ v, b: bodyFeats[i] ?? null })).filter(x => x.v !== null)
  if (present.length === 0 || hand2Presence(vecs) < HAND2_MIN_PRESENCE) return { vec: null, body: null }
  return {
    vec: fourBlocks(present.map(x => x.v!)),
    body: bodyTemporal(present.map(x => x.b)),
  }
}

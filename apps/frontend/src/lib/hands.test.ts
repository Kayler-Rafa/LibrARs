import { describe, it, expect } from 'vitest'
import {
  personSide, assignHands, computeHand2Vector, buildHand2Frame, hand2Temporal, hand2Presence,
  HAND2_DIM, HAND2_TEMPORAL_DIM,
} from './hands'
import {
  knnClassify, temporalKnnClassify, neighborDistance, combinedDistance,
  normalizeLandmarks, landmarksToVector, extractTemporalFeatures, HAND2_MISMATCH,
} from './classifier'
import { computeBodyFeatures } from './body'
import type { Landmark, PoseData, GestureEntry, Hand2Entry } from '@/types'

// Vídeo 640×480, pessoa de frente (mesmo cenário dos testes de corpo)
const W = 640, H = 480

function makePose(): PoseData {
  const px = (x: number, y: number) => ({ x: x / W, y: y / H })
  return {
    points: [px(320, 160), px(300, 140), px(340, 140), px(305, 185), px(335, 185), px(220, 300), px(420, 300)],
    ok: true, width: W, height: H,
  }
}

/** Mão "aberta, dedos para cima" com o pulso em (cx, cy) px. `spread` muda a forma. */
function makeHand(cx: number, cy: number, scale = 1, spread = 1): Landmark[] {
  const offsets: [number, number][] = [
    [0, 0],
    [-20, -10], [-35, -25], [-45, -40], [-50, -55],
    [-15, -50], [-17, -75], [-18, -90], [-18, -105],
    [0, -55], [0, -82], [0, -100], [0, -115],
    [14, -50], [16, -74], [17, -90], [17, -102],
    [26, -42], [30, -60], [32, -72], [33, -82],
  ]
  return offsets.map(([ox, oy], i) => ({
    x: (cx + ox * scale * (i > 0 ? spread : 1)) / W,
    y: (cy + oy * scale) / H,
    z: 0,
  }))
}

/** Mão fechada (punho): outra forma, para a mão de apoio. */
function makeFist(cx: number, cy: number): Landmark[] {
  return makeHand(cx, cy).map((p, i) => i === 0 ? p : ({
    x: (cx + (p.x * W - cx) * 0.6) / W,
    y: (cy + (p.y * H - cy) * 0.45) / H,
    z: 0,
  }))
}

const shape = (h: Landmark[]) => landmarksToVector(normalizeLandmarks(h))

describe('qual mão é a principal', () => {
  it('rótulo do MediaPipe (imagem sem espelho): "Left" é a mão direita da pessoa', () => {
    expect(personSide('Left')).toBe('direita')
    expect(personSide('Right')).toBe('esquerda')
    expect(personSide(undefined)).toBeNull()
  })

  it('uma mão só: ela é a principal, seja qual for', () => {
    const h = makeHand(200, 300)
    const r = assignHands([h], ['Right'], 'direita')
    expect(r.main).toBe(h)
    expect(r.second).toBeNull()
    expect(r.mainLabel).toBe('Right')
  })

  it('duas mãos: destro → principal é a direita; canhoto → a esquerda', () => {
    const right = makeHand(200, 300)   // direita da pessoa = à esquerda na imagem
    const left = makeHand(440, 300)
    const destro = assignHands([left, right], ['Right', 'Left'], 'direita')
    expect(destro.main).toBe(right)
    expect(destro.second).toBe(left)
    const canhoto = assignHands([left, right], ['Right', 'Left'], 'esquerda')
    expect(canhoto.main).toBe(left)
    expect(canhoto.second).toBe(right)
  })

  it('rótulos repetidos: decide pela posição na imagem', () => {
    const right = makeHand(200, 300)
    const left = makeHand(440, 300)
    const r = assignHands([left, right], ['Left', 'Left'], 'direita')
    expect(r.main).toBe(right)
    expect(r.second).toBe(left)
  })

  it('nenhuma mão', () => {
    expect(assignHands([], [], 'direita')).toEqual({ main: null, mainLabel: null, second: null })
  })
})

describe('vetor da segunda mão', () => {
  const main = makeHand(250, 350)
  const second = makeFist(420, 360)

  it('69 valores: forma da 2ª mão (63) + posição em relação à principal (6)', () => {
    const v = computeHand2Vector(main, second, W, H)!
    expect(v).toHaveLength(HAND2_DIM)
    expect(v.slice(0, 63)).toEqual(shape(second))
    // pulso da 2ª mão à direita da palma da principal → x relativo positivo
    expect(v[63]).toBeGreaterThan(0)
  })

  it('não muda se as duas mãos andam juntas ou se a pessoa se afasta (escala)', () => {
    const v = computeHand2Vector(main, second, W, H)!
    const moved = computeHand2Vector(makeHand(150, 300), makeFist(320, 310), W, H)!
    moved.forEach((x, i) => expect(x).toBeCloseTo(v[i], 6))

    // tudo pela metade do tamanho, em volta do mesmo ponto
    const half = (h: Landmark[]) => h.map(p => ({ x: (320 + (p.x * W - 320) / 2) / W, y: (240 + (p.y * H - 240) / 2) / H, z: 0 }))
    const small = computeHand2Vector(half(main), half(second), W, H)!
    small.forEach((x, i) => expect(x).toBeCloseTo(v[i], 6))
  })

  it('muda quando a 2ª mão muda de lugar em relação à principal', () => {
    const a = computeHand2Vector(main, makeFist(420, 360), W, H)!
    const b = computeHand2Vector(main, makeFist(250, 200), W, H)!   // acima da principal
    b.slice(0, 63).forEach((x, i) => expect(x).toBeCloseTo(a[i], 9))  // mesma forma
    expect(Math.abs(a[64] - b[64])).toBeGreaterThan(1)              // y relativo bem diferente
  })

  it('sem uma das mãos: null', () => {
    expect(computeHand2Vector(main, null, W, H)).toBeNull()
    expect(computeHand2Vector(null, second, W, H)).toBeNull()
    expect(buildHand2Frame(main, null, makePose(), W, H)).toBeNull()
  })

  it('registro por quadro: pontos brutos, vetor e corpo da 2ª mão', () => {
    const f = buildHand2Frame(main, second, makePose(), W, H)!
    expect(f.landmarks).toHaveLength(21)
    expect(f.vector).toHaveLength(HAND2_DIM)
    expect(f.features).toHaveLength(10)
    expect(f.features![0]).toBeCloseTo(computeBodyFeatures(second, makePose())![0], 4)
    expect(buildHand2Frame(main, second, null, W, H)!.features).toBeNull()
  })
})

describe('segunda mão no tempo (movimento)', () => {
  const main = makeHand(250, 350)
  const frames = (ys: number[]) => ys.map(y => computeHand2Vector(main, makeFist(420, y), W, H))

  it('menos da metade dos quadros com a 2ª mão → conta como sinal de uma mão', () => {
    const v = [...frames([360, 360]), null, null, null]
    expect(hand2Presence(v)).toBeCloseTo(0.4)
    expect(hand2Temporal(v)).toEqual({ vec: null, body: null })
  })

  it('276 valores; subir e descer a 2ª mão dão vetores diferentes', () => {
    const up = hand2Temporal(frames([400, 370, 340, 310, 280]))
    const down = hand2Temporal(frames([280, 310, 340, 370, 400]))
    expect(up.vec).toHaveLength(HAND2_TEMPORAL_DIM)
    // mesma média e mesmo desvio (as mesmas posições), velocidade com sinal trocado
    const VEL = 69 * 2
    expect(up.vec![VEL + 64]).toBeLessThan(0)     // y relativo diminui = sobe na imagem
    expect(down.vec![VEL + 64]).toBeGreaterThan(0)
  })
})

describe('k-NN com duas mãos', () => {
  const pose = makePose()
  const main = makeHand(250, 350)
  const mainVec = shape(main)
  const twoHandVec = computeHand2Vector(main, makeFist(420, 360), W, H)!

  // Dois sinais com a MESMA mão principal: X é de uma mão, Y usa a mão de apoio
  const lib: GestureEntry[] = [
    {
      id: 'x', name: 'X', samples: [mainVec, mainVec], sampleCount: 2, createdAt: '', updatedAt: '',
      samplesHand2: [{ vec: null, body: null }, { vec: null, body: null }],
    },
    {
      id: 'y', name: 'Y', samples: [mainVec, mainVec], sampleCount: 2, createdAt: '', updatedAt: '',
      samplesHand2: [{ vec: twoHandVec, body: null }, { vec: twoHandVec, body: null }],
    },
  ]

  it('sem a 2ª mão os dois sinais empatam (por isso ela importa)', () => {
    expect(knnClassify(mainVec, lib)).toBeNull()
  })

  it('consulta com uma mão → X; com as duas → Y', () => {
    expect(knnClassify(mainVec, lib, {}, null, { vec: null, body: null })?.name).toBe('X')
    const r = knnClassify(mainVec, lib, {}, null, { vec: twoHandVec, body: null })
    expect(r?.name).toBe('Y')
    expect(r?.usedHand2).toBe(true)
  })

  it('a 2ª mão em outro lugar não é confundida com Y', () => {
    const far = computeHand2Vector(main, makeFist(250, 120), W, H)!  // apoio bem acima
    const onlyY = lib.filter(g => g.name === 'Y')
    expect(knnClassify(mainVec, onlyY, {}, null, { vec: far, body: null })).toBeNull()
  })

  it('gravações antigas (2ª mão desconhecida) continuam sendo reconhecidas', () => {
    const old: GestureEntry[] = [
      { id: 'a', name: 'A', samples: [mainVec], sampleCount: 1, createdAt: '', updatedAt: '' },
    ]
    expect(knnClassify(mainVec, old, {}, null, { vec: twoHandVec, body: null })?.name).toBe('A')
    expect(knnClassify(mainVec, old, {}, null, { vec: null, body: null })?.name).toBe('A')
  })

  it('temporal: dois sinais iguais na mão principal, a mão de apoio sobe × desce', () => {
    const buffer = Array.from({ length: 10 }, () => mainVec)
    const seq = (ys: number[]) => hand2Temporal(ys.map(y => computeHand2Vector(main, makeFist(420, y), W, H)))
    const ys = [400, 380, 360, 340, 320, 300, 280, 260, 240, 220]
    const subir = seq(ys), descer = seq([...ys].reverse())
    const temporal = extractTemporalFeatures(buffer)
    const lib2: GestureEntry[] = [
      { id: 's', name: 'SUBIR', samples: [mainVec], temporalVectors: [temporal], temporalHand2: [subir],
        sampleCount: 1, createdAt: '', updatedAt: '' },
      { id: 'd', name: 'DESCER', samples: [mainVec], temporalVectors: [temporal], temporalHand2: [descer],
        sampleCount: 1, createdAt: '', updatedAt: '' },
    ]
    expect(temporalKnnClassify(buffer, lib2, {}, null, subir)?.name).toBe('SUBIR')
    expect(temporalKnnClassify(buffer, lib2, {}, null, descer)?.name).toBe('DESCER')
    // sem olhar a 2ª mão, empatam
    expect(temporalKnnClassify(buffer, lib2)).toBeNull()
  })

  it('com corpo: a 2ª mão também é comparada pela posição no corpo', () => {
    const second = makeFist(420, 360)
    const body2 = computeBodyFeatures(second, pose)!
    const q: Hand2Entry = { vec: twoHandVec, body: body2 }
    const same = neighborDistance(0, { hand2: q }, null, { vec: twoHandVec, body: body2 }, 1,
      { shape: 1.2, body: 1.0, hand2: 1.4 })
    expect(same.usedBody).toBe(true)
    expect(same.usedHand2).toBe(true)
    expect(same.dist).toBeCloseTo(0, 6)
    expect(same.limit).toBeCloseTo(Math.sqrt(1.2 ** 2 + 1.4 ** 2 + 1.0 ** 2), 6)
  })
})

describe('distância: compatível com a versão de uma mão', () => {
  const L = { shape: 1.2, body: 1.0, hand2: 1.4 }
  const body = [0, 0, 0.1, 0.2, 0, 0, 0.3, 0.2, 0.4, 0.1]
  const body2 = body.map(v => v + 0.1)

  it('sem 2ª mão de nenhum lado: igual à distância do Item 2', () => {
    const a = neighborDistance(0.5, { body }, body2, undefined, 1, L)
    const b = combinedDistance(0.5, body, body2, 1)
    expect(a.dist).toBeCloseTo(b.dist, 10)
    expect(a.limit).toBeCloseTo(Math.sqrt(1.2 ** 2 + 1.0 ** 2), 10)
    const c = neighborDistance(0.5, {}, null, null, 0, L)
    expect(c).toEqual({ dist: 0.5, limit: 1.2, usedBody: false, usedHand2: false })
  })

  it('uma mão × duas mãos: soma a penalidade e o limite não cresce', () => {
    const r = neighborDistance(0.3, { hand2: { vec: null, body: null } }, null,
      { vec: new Array(69).fill(0), body: null }, 0, L)
    expect(r.dist).toBeCloseTo(Math.hypot(0.3, HAND2_MISMATCH * 1.2), 10)
    expect(r.limit).toBeCloseTo(1.2, 10)
    expect(r.usedHand2).toBe(false)
  })

  it('as duas sem 2ª mão: nada muda', () => {
    const none = { vec: null, body: null }
    expect(neighborDistance(0.3, { hand2: none }, null, none, 0, L).dist).toBeCloseTo(0.3, 10)
  })
})

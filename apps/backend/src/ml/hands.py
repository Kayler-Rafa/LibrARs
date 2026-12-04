"""
Duas mãos — a segunda mão (a não dominante) como bloco OPCIONAL.

A mão principal continua nos vetores de sempre (63 por quadro, 252 temporal),
que não mudam de formato. A segunda mão vem em vetores separados, alinhados:

  por quadro (69):  forma da 2ª mão (63, normalizada pelo próprio pulso, igual à
                    principal) + posição da 2ª mão em relação à palma da
                    principal (6: pulso, centro da palma e ponta do indicador,
                    em "comprimentos de mão")
  corpo (10):       as mesmas 10 features de corpo do Item 2, calculadas para a 2ª mão

Por amostra/gravação guardamos um objeto com três estados possíveis:
  None                         → desconhecido (gravação anterior às duas mãos)
  {"vec": None, "body": None}  → gravação de UMA mão (2ª mão ausente)
  {"vec": [...], "body": ...}  → gravação de DUAS mãos

O movimento das duas mãos fica nos 4 blocos temporais (média, desvio,
velocidade, deslocamento): o da 2ª mão em relação à principal (posição
relativa) e em relação ao corpo (features de corpo da 2ª mão).
"""
import numpy as np

from .body import BODY_DIM, four_blocks, body_temporal

HAND2_DIM = 69             # 63 forma + 6 posição relativa à mão principal
HAND2_TEMPORAL_DIM = 276   # 69 × 4 blocos
MIN_PRESENCE = 0.5         # fração mínima de quadros com a 2ª mão para contar como "duas mãos"


def frame_hand2(
    hand2: list[dict | None] | None, n_frames: int
) -> tuple[list[list[float] | None], list[list[float] | None]] | None:
    """
    Por quadro: (vetor de 69 ou None, features de corpo da 2ª mão ou None).
    Devolve None quando o cliente não mandou a 2ª mão (versão antiga do app).
    """
    if hand2 is None:
        return None
    vecs: list[list[float] | None] = []
    feats: list[list[float] | None] = []
    for h in hand2[:n_frames]:
        v = h.get("vector") if h else None
        ok = v is not None and len(v) == HAND2_DIM
        vecs.append(list(v) if ok else None)
        f = h.get("features") if (h and ok) else None
        feats.append(list(f) if f is not None and len(f) == BODY_DIM else None)
    return vecs, feats


def presence(vecs: list[list[float] | None]) -> float:
    """Fração dos quadros com a segunda mão."""
    if not vecs:
        return 0.0
    return sum(1 for v in vecs if v is not None) / len(vecs)


def _mean(rows: list[list[float]]) -> list[float]:
    return np.mean(np.array(rows, dtype=np.float32), axis=0).tolist()


def hand2_for_groups(
    vecs: list[list[float] | None],
    feats: list[list[float] | None],
    groups: list[list[int]],
) -> list[dict]:
    """
    2ª mão de cada amostra (alinhada a `sampled`). Se a 2ª mão aparece em pelo
    menos metade dos quadros do grupo, a amostra leva a média deles; senão a
    amostra é de uma mão só (vec = None).
    """
    out: list[dict] = []
    for g in groups:
        present = [i for i in g if vecs[i] is not None]
        if not g or len(present) / len(g) < MIN_PRESENCE:
            out.append({"vec": None, "body": None})
            continue
        if len(present) == 1:
            i = present[0]
            out.append({"vec": vecs[i], "body": feats[i]})
            continue
        body = [feats[i] for i in present if feats[i] is not None]
        out.append({
            "vec": _mean([vecs[i] for i in present]),
            "body": _mean(body) if body else None,
        })
    return out


def hand2_temporal(
    vecs: list[list[float] | None], feats: list[list[float] | None]
) -> dict:
    """
    Vetor temporal da 2ª mão para a gravação inteira:
      vec  (276) — 4 blocos sobre os quadros com a 2ª mão; None se ela aparece
                   em menos da metade dos quadros (gravação de uma mão)
      body (40)  — 4 blocos sobre as features de corpo da 2ª mão (None sem pose)
      presence   — fração dos quadros com a 2ª mão
    """
    p = presence(vecs)
    valid = [v for v in vecs if v is not None]
    if not valid or p < MIN_PRESENCE:
        return {"vec": None, "body": None, "presence": round(p, 4)}
    present_feats = [feats[i] for i, v in enumerate(vecs) if v is not None]
    return {
        "vec": four_blocks(np.array(valid, dtype=np.float32)),
        "body": body_temporal(present_feats),
        "presence": round(p, 4),
    }

#!/usr/bin/env python3
"""
Avaliação offline do LibrARs (configurações A × B, com e sem a segunda mão).

Entrada: o arquivo baixado em Painel do Administrador → "Exportar dataset"
(libras-dataset-*.json). Só usa a biblioteca padrão do Python.

    python avaliar.py libras-dataset-2026-12-06.json
    python avaliar.py dados.json --modo loro          # deixa uma gravação de fora
    python avaliar.py dados.json --desde 2026-12-04 --excluir P03

Protocolo (especificação do TCC):
  - Modo "lopo" (padrão): leave-one-participant-out. Cada gravação de um
    participante é comparada com a biblioteca formada SÓ pelas gravações dos
    outros participantes (sinalizante fora do treino, como na linha de base de
    35,5% da Seção 6.4). Só entram as gravações cujo sinal foi gravado por pelo
    menos um outro participante.
  - Modo "loro": leave-one-recording-out. A biblioteca é tudo menos a própria
    gravação (inclui as outras repetições da mesma pessoa). Mede o sistema
    DEPENDENTE do sinalizante — não é comparável à linha de base.

Classificador: o mesmo k-NN temporal da plataforma (apps/frontend/src/lib/
classifier.ts): k = 5, voto ponderado por 1/(d² + 1e-6), confiança ≥ 0,6,
margem ≥ 0,15, limite de distância do vizinho mais próximo. Cada gravação vira
um vetor temporal (média, desvio, velocidade média e deslocamento) da forma da
mão principal (252), do corpo (40) e da segunda mão (276 + 40).

Configurações:
  A   forma da mão principal
  B   forma + corpo (w = 1)                      ← hipótese H1: B > A
  A2  forma + segunda mão
  B2  forma + corpo + segunda mão                ← o que a plataforma usa hoje

Saída: resumo no terminal e uma pasta com relatorio.md, predicoes.csv e as
matrizes de confusão. Participantes aparecem só como códigos (P01, P02…, pela
ordem da primeira gravação) — nenhum nome é escrito.
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import os
import sys
from collections import Counter, defaultdict

# ── Parâmetros do classificador (iguais a classifier.ts / body.ts / hands.ts) ──
K = 5
CONF_MIN = 0.6
MARGIN_MIN = 0.15
LIM_SHAPE, LIM_BODY, LIM_HAND2 = 3.5, 1.5, 4.5   # DIST_TEMPORAL
HAND2_MISMATCH = 0.75
BODY_W = 1.0
BODY_MIN_RATIO = 0.5       # quadros com pose para haver vetor de corpo
HAND2_MIN_PRESENCE = 0.5   # quadros com a 2ª mão para a gravação ser "de duas mãos"

CONFIGS = {
    "A":  {"body": False, "hand2": False, "desc": "forma da mão principal"},
    "B":  {"body": True,  "hand2": False, "desc": "forma + corpo"},
    "A2": {"body": False, "hand2": True,  "desc": "forma + 2ª mão"},
    "B2": {"body": True,  "hand2": True,  "desc": "forma + corpo + 2ª mão (plataforma atual)"},
}
COMPARACOES = [
    ("A", "B", "efeito do corpo (H1)"),
    ("A2", "B2", "efeito do corpo, com 2ª mão"),
    ("A", "A2", "efeito da 2ª mão"),
    ("B", "B2", "efeito da 2ª mão, com corpo"),
]


# ── Vetores temporais ──────────────────────────────────────────────────────────

def four_blocks(rows: list[list[float]]) -> list[float]:
    n, dim = len(rows), len(rows[0])
    mean = [sum(r[i] for r in rows) / n for i in range(dim)]
    std = [math.sqrt(sum((r[i] - mean[i]) ** 2 for r in rows) / n) for i in range(dim)]
    if n >= 2:
        vel = [sum(rows[k][i] - rows[k - 1][i] for k in range(1, n)) / (n - 1) for i in range(dim)]
    else:
        vel = [0.0] * dim
    disp = [rows[-1][i] - rows[0][i] for i in range(dim)]
    return mean + std + vel + disp


def body_temporal(feats: list[list[float] | None]) -> list[float] | None:
    valid = [f for f in feats if f is not None]
    if not feats or not valid or len(valid) / len(feats) < BODY_MIN_RATIO:
        return None
    return four_blocks(valid)


def recording_vectors(r: dict) -> dict:
    frames = [f for f in r.get("frames") or [] if f and len(f) == 63]
    shape = four_blocks(frames) if frames else None

    body = r.get("body")
    feats = None
    if isinstance(body, list) and len(body) == len(r.get("frames") or []):
        feats = [b.get("features") if (b and b.get("pose_ok") and b.get("features")) else None for b in body]
    body_t = body_temporal(feats) if feats else None

    # 2ª mão: None = gravação anterior às duas mãos (desconhecido)
    h2 = r.get("hand2")
    hand2 = None
    if isinstance(h2, list):
        vecs = [h.get("vector") if h and h.get("vector") and len(h["vector"]) == 69 else None for h in h2]
        bfeats = [h.get("features") if h and h.get("features") else None for h in h2]
        present = [i for i, v in enumerate(vecs) if v is not None]
        presence = len(present) / len(vecs) if vecs else 0.0
        if present and presence >= HAND2_MIN_PRESENCE:
            hand2 = {"vec": four_blocks([vecs[i] for i in present]),
                     "body": body_temporal([bfeats[i] for i in present]), "presence": presence}
        else:
            hand2 = {"vec": None, "body": None, "presence": presence}
    return {"shape": shape, "body": body_t, "hand2": hand2}


# ── Distâncias ─────────────────────────────────────────────────────────────────

def shape_dist(a, b):
    s = 0.0
    for i in range(len(a)):
        d = (a[i] - b[i]) ** 2
        s += d * 0.25 if i % 3 == 2 else d   # z com peso 0,5 (como na plataforma)
    return math.sqrt(s)


def sq(a, b):
    return sum((x - y) ** 2 for x, y in zip(a, b))


def hand2_dist(a, b):
    s = 0.0
    for i in range(len(a)):
        j = i % 69
        d = (a[i] - b[i]) ** 2
        s += d * 0.25 if (j < 63 and j % 3 == 2) else d
    return math.sqrt(s)


class PairCache:
    """Componentes da distância entre duas gravações, calculados uma vez só."""

    def __init__(self, vecs):
        self.v = vecs
        self.c = {}

    def get(self, i, j):
        key = (i, j) if i < j else (j, i)
        if key not in self.c:
            a, b = self.v[key[0]], self.v[key[1]]
            comp = {"shape": shape_dist(a["shape"], b["shape"])}
            comp["body"] = sq(a["body"], b["body"]) if a["body"] and b["body"] else None
            ha, hb = a["hand2"], b["hand2"]
            if ha is None or hb is None:
                comp["h2"] = "desconhecido"
            elif ha["vec"] and hb["vec"]:
                comp["h2"] = "ambas"
                comp["h2d"] = hand2_dist(ha["vec"], hb["vec"])
                comp["h2body"] = sq(ha["body"], hb["body"]) if ha["body"] and hb["body"] else None
            elif bool(ha["vec"]) != bool(hb["vec"]):
                comp["h2"] = "diferente"
            else:
                comp["h2"] = "nenhuma"
            self.c[key] = comp
        return self.c[key]


def distance(comp, cfg):
    """Mesma conta de neighborDistance() em classifier.ts."""
    w = BODY_W if cfg["body"] else 0.0
    d2 = comp["shape"] ** 2
    lim2 = LIM_SHAPE ** 2
    body_terms = 0
    if w and comp["body"] is not None:
        d2 += w * comp["body"]
        body_terms += 1
    if cfg["hand2"]:
        if comp["h2"] == "ambas":
            d2 += comp["h2d"] ** 2
            lim2 += LIM_HAND2 ** 2
            if w and comp["h2body"] is not None:
                d2 += w * comp["h2body"]
                body_terms += 1
        elif comp["h2"] == "diferente":
            d2 += (HAND2_MISMATCH * LIM_SHAPE) ** 2
    lim2 += w * LIM_BODY ** 2 * body_terms
    return math.sqrt(d2), math.sqrt(lim2)


def classify(neighbors):
    """neighbors: lista de (dist, limite, nome). Devolve (previsto|None, confiança, previsto_sem_limiar, 1-NN)."""
    if not neighbors:
        return None, 0.0, None, None
    neighbors.sort(key=lambda n: n[0])
    weights = defaultdict(float)
    for d, _, name in neighbors[:K]:
        weights[name] += 1.0 / (d ** 2 + 1e-6)
    total = sum(weights.values())
    ranked = sorted(weights.items(), key=lambda kv: -kv[1])
    raw_winner = ranked[0][0]
    conf = ranked[0][1] / total
    runner = ranked[1][1] / total if len(ranked) > 1 else 0.0
    nn = neighbors[0][2]
    if neighbors[0][0] > neighbors[0][1]:
        return None, conf, raw_winner, nn
    if conf < CONF_MIN or conf - runner < MARGIN_MIN:
        return None, conf, raw_winner, nn
    return raw_winner, conf, raw_winner, nn


# ── Estatística ────────────────────────────────────────────────────────────────

def wilson(k, n, z=1.96):
    if n == 0:
        return (0.0, 0.0)
    p = k / n
    den = 1 + z * z / n
    c = (p + z * z / (2 * n)) / den
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / den
    return (max(0.0, c - h), min(1.0, c + h))


def mcnemar_exact(b, c):
    """Teste de McNemar exato (binomial bicaudal) sobre os pares discordantes."""
    n = b + c
    if n == 0:
        return 1.0
    k = min(b, c)
    p = sum(math.comb(n, i) for i in range(k + 1)) / 2 ** n
    return min(1.0, 2 * p)


def pct(x):
    return f"{100 * x:.1f}%"


# ── Programa ───────────────────────────────────────────────────────────────────

def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("arquivo", help="libras-dataset-*.json exportado pelo painel")
    ap.add_argument("--modo", choices=["lopo", "loro"], default="lopo",
                    help="lopo = participante fora (padrão, protocolo da spec); loro = gravação fora")
    ap.add_argument("--desde", help="só gravações a partir desta data (AAAA-MM-DD)")
    ap.add_argument("--excluir", nargs="*", default=[], help="códigos de participante a excluir (ex.: P01)")
    ap.add_argument("--sinais", nargs="*", default=None, help="só estes sinais (nomes exatos)")
    ap.add_argument("--min-cobertura", type=float, default=0.8, help="hand_ratio mínimo da gravação (padrão 0,8)")
    ap.add_argument("--saida", help="pasta de saída (padrão: avaliacao-<modo> ao lado do arquivo)")
    args = ap.parse_args()

    with open(args.arquivo, encoding="utf-8") as fh:
        data = json.load(fh)

    # Códigos anônimos pela ordem da primeira gravação de cada participante
    first = {}
    for r in data:
        pid = r["participant"]["id"]
        first[pid] = min(first.get(pid, r["collected_at"]), r["collected_at"])
    code = {pid: f"P{i + 1:02d}" for i, pid in enumerate(sorted(first, key=first.get))}

    recs = []
    for r in data:
        if args.desde and r["collected_at"][:10] < args.desde:
            continue
        if code[r["participant"]["id"]] in args.excluir:
            continue
        if args.sinais is not None and r["gesture_name"] not in args.sinais:
            continue
        if (r.get("hand_ratio") or 0) < args.min_cobertura:
            continue
        v = recording_vectors(r)
        if v["shape"] is None:
            continue
        recs.append({"id": r["recording_id"], "sign": r["gesture_name"], "p": code[r["participant"]["id"]],
                     "participant": r["participant"], "v": v})

    if not recs:
        sys.exit("Nenhuma gravação depois dos filtros.")

    print(f"\n{len(recs)} gravações · {len({r['p'] for r in recs})} participantes · "
          f"{len({r['sign'] for r in recs})} sinais · modo {args.modo.upper()}")

    # Quem gravou cada sinal
    signers = defaultdict(set)
    for r in recs:
        signers[r["sign"]].add(r["p"])

    # Gravações avaliáveis: no LOPO, o sinal precisa existir em OUTRO participante
    def library(i):
        q = recs[i]
        if args.modo == "lopo":
            return [j for j, r in enumerate(recs) if r["p"] != q["p"]]
        return [j for j in range(len(recs)) if j != i]

    def eligible(i):
        q = recs[i]
        if args.modo == "lopo":
            return len(signers[q["sign"]] - {q["p"]}) > 0
        return sum(1 for r in recs if r["sign"] == q["sign"]) > 1

    queries = [i for i in range(len(recs)) if eligible(i)]
    skipped = len(recs) - len(queries)
    if not queries:
        print("\n⚠️  Nenhuma gravação pode ser avaliada neste modo.")
        if args.modo == "lopo":
            print("   No LOPO, cada sinal precisa ter sido gravado por pelo menos 2 participantes,")
            print("   e aqui cada sinal foi gravado por uma pessoa só:")
            for s in sorted(signers):
                print(f"     {s}: {', '.join(sorted(signers[s]))}")
            print("   → Na próxima coleta, todos os participantes devem gravar a MESMA lista de sinais.")
            print("   → Para testar o sistema com estes dados, rode com --modo loro.")
        sys.exit(1)
    if skipped:
        print(f"   ({skipped} gravações ficaram de fora: o sinal não existe na biblioteca de comparação)")

    cache = PairCache([r["v"] for r in recs])
    results = {c: [] for c in CONFIGS}
    for i in queries:
        lib = library(i)
        for cname, cfg in CONFIGS.items():
            neigh = []
            for j in lib:
                d, lim = distance(cache.get(i, j), cfg)
                neigh.append((d, lim, recs[j]["sign"]))
            pred, conf, raw, nn = classify(neigh)
            results[cname].append({"i": i, "pred": pred, "conf": conf, "raw": raw,
                                   "ok": pred == recs[i]["sign"], "raw_ok": raw == recs[i]["sign"],
                                   "nn_ok": nn == recs[i]["sign"]})

    n = len(queries)
    two_hand = sum(1 for i in queries if recs[i]["v"]["hand2"] and recs[i]["v"]["hand2"]["vec"])
    with_body = sum(1 for i in queries if recs[i]["v"]["body"])

    # ── Resumo no terminal ──
    print(f"\nGravações avaliadas: {n}  (com corpo: {with_body} · de duas mãos: {two_hand})\n")
    print(f"{'Config':<6} {'Acerto':>8} {'IC 95%':>17} {'Erro':>7} {'Rejeição':>9} {'Sem limiar':>11} {'1-NN':>7}  Descrição")
    summary = {}
    for cname, res in results.items():
        k = sum(r["ok"] for r in res)
        rej = sum(r["pred"] is None for r in res)
        err = n - k - rej
        raw = sum(r["raw_ok"] for r in res)
        nn = sum(r["nn_ok"] for r in res)
        lo, hi = wilson(k, n)
        summary[cname] = {"k": k, "rej": rej, "err": err, "raw": raw, "nn": nn, "lo": lo, "hi": hi}
        print(f"{cname:<6} {pct(k / n):>8} {pct(lo) + '–' + pct(hi):>17} {pct(err / n):>7} {pct(rej / n):>9} "
              f"{pct(raw / n):>11} {pct(nn / n):>7}  {CONFIGS[cname]['desc']}")

    print("\nMcNemar (rejeição conta como erro):")
    mc = []
    for a, b, label in COMPARACOES:
        ra = {r["i"]: r["ok"] for r in results[a]}
        rb = {r["i"]: r["ok"] for r in results[b]}
        only_a = sum(1 for i in queries if ra[i] and not rb[i])
        only_b = sum(1 for i in queries if rb[i] and not ra[i])
        p = mcnemar_exact(only_a, only_b)
        mc.append((a, b, label, only_a, only_b, p))
        print(f"  {a} × {b}  ({label}): só {a} acertou {only_a}, só {b} acertou {only_b} → p = {p:.4f}")

    # ── Arquivos ──
    out = args.saida or os.path.join(os.path.dirname(os.path.abspath(args.arquivo)), f"avaliacao-{args.modo}")
    os.makedirs(out, exist_ok=True)

    with open(os.path.join(out, "predicoes.csv"), "w", newline="", encoding="utf-8") as fh:
        wr = csv.writer(fh, delimiter=";")
        wr.writerow(["gravacao", "participante", "sinal", "duas_maos", "tem_corpo"]
                    + [f"{c}_{x}" for c in CONFIGS for x in ("previsto", "confianca", "acertou")])
        for qi, i in enumerate(queries):
            r = recs[i]
            row = [r["id"], r["p"], r["sign"],
                   int(bool(r["v"]["hand2"] and r["v"]["hand2"]["vec"])), int(bool(r["v"]["body"]))]
            for c in CONFIGS:
                x = results[c][qi]
                row += [x["pred"] or "(rejeitado)", f"{x['conf']:.3f}".replace(".", ","), int(x["ok"])]
            wr.writerow(row)

    signs = sorted({recs[i]["sign"] for i in queries})
    for c in CONFIGS:
        conf_m = Counter((recs[x["i"]]["sign"], x["pred"] or "(rejeitado)") for x in results[c])
        cols = signs + ["(rejeitado)"]
        with open(os.path.join(out, f"confusao_{c}.csv"), "w", newline="", encoding="utf-8") as fh:
            wr = csv.writer(fh, delimiter=";")
            wr.writerow(["pedido \\ reconhecido"] + cols)
            for s in signs:
                wr.writerow([s] + [conf_m.get((s, col), 0) for col in cols])

    # Por sinal e por participante (configuração B2 = plataforma atual, e A/B)
    def by(key):
        rows = defaultdict(lambda: {c: [0, 0] for c in CONFIGS})
        for c in CONFIGS:
            for x in results[c]:
                kk = recs[x["i"]][key]
                rows[kk][c][0] += x["ok"]
                rows[kk][c][1] += 1
        return rows

    md = []
    md.append(f"# Avaliação offline — modo {args.modo.upper()}\n")
    md.append(f"Arquivo: `{os.path.basename(args.arquivo)}` · {n} gravações avaliadas "
              f"({two_hand} de duas mãos, {with_body} com corpo) · "
              f"{len({recs[i]['p'] for i in queries})} participantes · {len(signs)} sinais.\n")
    if args.modo == "loro":
        md.append("> **Atenção:** modo LORO (uma gravação fora por vez). A biblioteca inclui as outras "
                  "repetições do MESMO participante — mede o sistema dependente do sinalizante e **não é "
                  "comparável** à linha de base de 35,5% (sinalizante fora do treino).\n")
    else:
        md.append("Protocolo da especificação: leave-one-participant-out (sinalizante fora do treino), "
                  "comparável à linha de base de 35,5% da Seção 6.4.\n")
    if skipped:
        md.append(f"{skipped} gravações não entraram (o sinal não existe na biblioteca de comparação).\n")
    md.append("Rejeição conta como erro na acurácia. \"Sem limiar\" = vencedor do voto k-NN sem os "
              "limites de distância/confiança/margem; \"1-NN\" = sinal do vizinho mais próximo "
              "(os dois mostram a separabilidade bruta, sem as regras de rejeição).\n")
    md.append("| Config | Descrição | Acerto | IC 95% (Wilson) | Erro | Rejeição | Sem limiar | 1-NN |")
    md.append("|---|---|---|---|---|---|---|---|")
    for c, s in summary.items():
        md.append(f"| {c} | {CONFIGS[c]['desc']} | {pct(s['k'] / n)} ({s['k']}/{n}) | "
                  f"{pct(s['lo'])}–{pct(s['hi'])} | {pct(s['err'] / n)} | {pct(s['rej'] / n)} | "
                  f"{pct(s['raw'] / n)} | {pct(s['nn'] / n)} |")
    md.append("\n## Teste de McNemar (exato)\n")
    md.append("| Comparação | O que mede | Só o 1º acertou | Só o 2º acertou | p |")
    md.append("|---|---|---|---|---|")
    for a, b, label, oa, ob, p in mc:
        md.append(f"| {a} × {b} | {label} | {oa} | {ob} | {p:.4f} |")
    for key, title in (("sign", "Por sinal"), ("p", "Por participante")):
        md.append(f"\n## {title}\n")
        md.append("| | " + " | ".join(CONFIGS) + " |")
        md.append("|---" * (len(CONFIGS) + 1) + "|")
        for kk, vals in sorted(by(key).items()):
            md.append(f"| {kk} | " + " | ".join(
                f"{pct(v[0] / v[1])} ({v[0]}/{v[1]})" for v in vals.values()) + " |")
    md.append("\n## Parâmetros\n")
    md.append(f"k = {K}; confiança ≥ {CONF_MIN}; margem ≥ {MARGIN_MIN}; limites temporais: forma {LIM_SHAPE}, "
              f"corpo {LIM_BODY}, 2ª mão {LIM_HAND2}; penalidade uma×duas mãos {HAND2_MISMATCH} × {LIM_SHAPE}; "
              f"w = {BODY_W}; cobertura mínima da mão {args.min_cobertura}.")
    with open(os.path.join(out, "relatorio.md"), "w", encoding="utf-8") as fh:
        fh.write("\n".join(md) + "\n")

    print(f"\nArquivos em: {out}")
    print("  relatorio.md · predicoes.csv · confusao_<config>.csv")


if __name__ == "__main__":
    main()

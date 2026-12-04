import json
import uuid
from fastapi import APIRouter, HTTPException, Depends
from .. import database as db
from ..auth.deps import get_current_user
from ..ml.classifier import weighted_knn
from ..ml.compressor import compress_samples
from ..ml.quality import filter_outliers
from ..ml.temporal import extract_temporal_features
from ..ml.body import frame_features, sample_frames, body_for_groups, body_temporal, pose_ratio
from ..ml.hands import frame_hand2, hand2_for_groups, hand2_temporal, presence
from .schemas import GestureCreate, ClassifyRequest, CompressRequest, RecordingCreate

router = APIRouter()
# Item 1 — DELETE /api/recordings/{id} (prefixo /api, montado no main)
recordings_router = APIRouter()


def _parse_jsonb(value) -> list:
    if isinstance(value, list):
        return value
    if value:
        return json.loads(value)
    return []


def _parse_json_obj(value) -> dict | None:
    if isinstance(value, dict):
        return value
    if isinstance(value, str) and value:
        parsed = json.loads(value)
        return parsed if isinstance(parsed, dict) else None
    return None


def _row_to_out(row: dict) -> dict:
    ca = row["created_at"]
    ua = row["updated_at"]
    return {
        "id": str(row["id"]),
        "name": row["name"],
        "samples": _parse_jsonb(row["samples"]),
        "temporal_features": _parse_jsonb(row.get("samples_temporal") or []),
        "sample_count": row["sample_count"],
        "created_at": ca.isoformat() if hasattr(ca, "isoformat") else str(ca),
        "updated_at": ua.isoformat() if hasattr(ua, "isoformat") else str(ua),
    }


@router.get("")
async def list_gestures(current_user: dict = Depends(get_current_user)):
    rows = await db.fetch(
        "SELECT id, name, samples, samples_temporal, sample_count, created_at, updated_at"
        " FROM gestures WHERE user_id = $1 ORDER BY created_at ASC",
        current_user["user_id"],
    )
    return [_row_to_out(r) for r in rows]


@router.get("/dataset")
async def collective_dataset(
    exclude_user: str | None = None,
    _: dict = Depends(get_current_user),
):
    """
    Base coletiva: amostras de TODOS os participantes agregadas por nome de gesto.
    Retorna amostras comprimidas (compatibilidade) + vetor temporal de cada gravação
    (para o classificador temporal no navegador).
    """
    CAP_PER_NAME = 120

    # Item 1: a base coletiva agora vem das gravações (uma por repetição).
    # Modo avaliação: sem as gravações do participante avaliado (sinalizante fora
    # do treino, como na linha de base da Seção 6.4)
    if exclude_user:
        try:
            uuid.UUID(exclude_user)
        except ValueError:
            raise HTTPException(400, "exclude_user inválido")
    rows = await db.fetch(
        "SELECT gesture_name, sampled, temporal, sampled_body, temporal_body,"
        " sampled_hand2, temporal_hand2"
        " FROM gesture_recordings"
        " WHERE ($1::uuid IS NULL OR user_id <> $1::uuid)"
        " ORDER BY created_at DESC",
        exclude_user,
    )

    agg: dict[str, dict] = {}
    for r in rows:
        name = r["gesture_name"]
        samples = _parse_jsonb(r["sampled"])
        temporal = _parse_jsonb(r["temporal"])
        # Item 2: corpo alinhado amostra a amostra (null onde não há pose válida)
        samples_body = _parse_jsonb(r["sampled_body"])
        if len(samples_body) != len(samples):
            samples_body = [None] * len(samples)
        temporal_body = _parse_jsonb(r["temporal_body"]) or None
        # Duas mãos: None = gravação antiga (2ª mão desconhecida); {"vec": None} = uma mão
        samples_hand2 = _parse_jsonb(r["sampled_hand2"])
        if len(samples_hand2) != len(samples):
            samples_hand2 = [None] * len(samples)
        temporal_hand2 = _parse_json_obj(r["temporal_hand2"])

        bucket = agg.setdefault(name, {
            "samples": [], "samples_body": [], "samples_hand2": [],
            "temporal_vectors": [], "temporal_body": [], "temporal_hand2": [],
        })
        room = CAP_PER_NAME - len(bucket["samples"])
        if room > 0:
            bucket["samples"].extend(samples[:room])
            bucket["samples_body"].extend(samples_body[:room])
            bucket["samples_hand2"].extend(samples_hand2[:room])
        if temporal:
            bucket["temporal_vectors"].append(temporal)
            bucket["temporal_body"].append(temporal_body)
            bucket["temporal_hand2"].append(
                {"vec": temporal_hand2.get("vec"), "body": temporal_hand2.get("body")}
                if temporal_hand2 else None
            )

    return [
        {
            "name": name,
            "samples": data["samples"],
            "samples_body": data["samples_body"],
            "temporal_vectors": data["temporal_vectors"],
            "temporal_body": data["temporal_body"],
            "samples_hand2": data["samples_hand2"],
            "temporal_hand2": data["temporal_hand2"],
        }
        for name, data in agg.items()
    ]


@router.get("/user/{user_id}")
async def list_user_gestures(user_id: str, current_user: dict = Depends(get_current_user)):
    if str(current_user["user_id"]) != user_id:
        raise HTTPException(403, "Acesso negado")

    rows = await db.fetch(
        "SELECT id, name, samples, sample_count FROM gestures"
        " WHERE user_id = $1 ORDER BY created_at ASC",
        user_id,
    )
    return [
        {
            "id": str(r["id"]),
            "name": r["name"],
            "samples": _parse_jsonb(r["samples"]),
            "sample_count": r["sample_count"],
        }
        for r in rows
    ]


@router.post("", status_code=201)
async def upsert_gesture(
    body: GestureCreate,
    current_user: dict = Depends(get_current_user),
):
    raw_samples = body.samples

    clean, _ = filter_outliers(body.samples)
    compressed = compress_samples(clean, n_clusters=20)

    # Extrai vetor temporal 252-dim a partir da sequência bruta de frames
    temporal_features = extract_temporal_features(raw_samples)

    gesture_name = body.name.strip().upper()

    row = await db.fetchrow(
        """
        INSERT INTO gestures (id, user_id, name, samples, samples_raw, samples_temporal, sample_count)
        VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7)
        ON CONFLICT (user_id, name) DO UPDATE
          SET samples          = EXCLUDED.samples,
              samples_raw      = EXCLUDED.samples_raw,
              samples_temporal = EXCLUDED.samples_temporal,
              sample_count     = EXCLUDED.sample_count,
              updated_at       = now()
        RETURNING id, name, samples, samples_temporal, sample_count, created_at, updated_at
        """,
        body.id if body.id else None,
        current_user["user_id"],
        gesture_name,
        compressed,
        raw_samples,
        temporal_features,
        len(compressed),
    )
    return _row_to_out(row)


@router.delete("/{gesture_id}")
async def delete_gesture(gesture_id: str, current_user: dict = Depends(get_current_user)):
    rows = await db.fetch(
        "DELETE FROM gestures WHERE id = $1 AND user_id = $2 RETURNING id",
        gesture_id,
        current_user["user_id"],
    )
    if not rows:
        raise HTTPException(404, "Gesto não encontrado")
    return {"ok": True}


@router.post("/classify")
async def classify_gesture(
    body: ClassifyRequest,
    current_user: dict = Depends(get_current_user),
):
    result = weighted_knn(body.vector, body.gestures)
    if result is None:
        return {"name": None, "confidence": 0.0}
    return result


@router.post("/compress")
async def compress_gesture_samples(
    body: CompressRequest,
    current_user: dict = Depends(get_current_user),
):
    compressed = compress_samples(body.samples)
    return {
        "samples": compressed,
        "original_count": len(body.samples),
        "compressed_count": len(compressed),
    }


# ── Item 1: gravações (uma por repetição) ─────────────────────────────────────

@router.post("/{name}/recordings", status_code=201)
async def create_recording(
    name: str,
    body: RecordingCreate,
    current_user: dict = Depends(get_current_user),
):
    """Cria uma gravação. Nunca sobrescreve as anteriores (append-only)."""
    gesture_name = name.strip().upper()
    if not gesture_name:
        raise HTTPException(400, "Nome do gesto inválido")

    # Item 4: sem aceite do termo de consentimento, nenhuma gravação é guardada.
    user_row = await db.fetchrow(
        "SELECT consent_at, mao_dominante FROM users WHERE id = $1", current_user["user_id"]
    )
    if user_row is None or user_row["consent_at"] is None:
        raise HTTPException(
            403, "É preciso aceitar o termo de consentimento antes de gravar."
        )

    # Item 2: corpo por quadro (pontos da pose + 10 features), alinhado a frames
    body_frames = [b.model_dump() for b in body.body] if body.body else None
    feats = frame_features(body_frames, len(body.frames))

    # A forma da mão é amostrada como antes; o corpo acompanha cada amostra
    sampled, groups = sample_frames(body.frames, n_clusters=20)
    sampled_body = body_for_groups(feats, groups)
    temporal = extract_temporal_features(body.frames)
    temporal_body = body_temporal(feats)
    # Fração de quadros com pose válida, medida no servidor a partir do que chegou
    ratio = pose_ratio(feats) if body_frames else 0.0

    # Duas mãos: a 2ª mão acompanha as mesmas amostras; None = app antigo (desconhecido)
    hand2_frames = (
        [h.model_dump() if h else None for h in body.hand2] if body.hand2 is not None else None
    )
    h2 = frame_hand2(hand2_frames, len(body.frames))
    if h2 is not None:
        vecs2, feats2 = h2
        sampled_hand2 = hand2_for_groups(vecs2, feats2, groups)
        temporal_hand2 = hand2_temporal(vecs2, feats2)
        hand2_ratio = presence(vecs2)
    else:
        sampled_hand2 = temporal_hand2 = hand2_ratio = None

    row = await db.fetchrow(
        """
        INSERT INTO gesture_recordings
            (user_id, gesture_name, frames, body, sampled, temporal,
             sampled_body, temporal_body,
             hand_ratio, pose_ratio, source, app_version,
             hand2, sampled_hand2, temporal_hand2, hand2_ratio, dominant_hand)
        VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6::jsonb,
                $7::jsonb, $8::jsonb, $9, $10, $11, $12,
                $13::jsonb, $14::jsonb, $15::jsonb, $16, $17)
        RETURNING id, created_at
        """,
        current_user["user_id"], gesture_name,
        body.frames, body_frames, sampled, temporal,
        sampled_body, temporal_body,
        body.hand_ratio, ratio, body.source, body.app_version,
        hand2_frames, sampled_hand2, temporal_hand2, hand2_ratio,
        body.dominant_hand or user_row["mao_dominante"],
    )
    return {
        "id": str(row["id"]),
        "gesture_name": gesture_name,
        "created_at": row["created_at"].isoformat(),
        "sampled_count": len(sampled),
        "frame_count": len(body.frames),
        "pose_ratio": ratio,
        # devolvidos para o classificador local reconhecer o gesto imediatamente
        "sampled": sampled,
        "temporal": temporal,
        "sampled_body": sampled_body,
        "temporal_body": temporal_body,
        "hand2_ratio": hand2_ratio,
        "sampled_hand2": sampled_hand2,
        "temporal_hand2": (
            {"vec": temporal_hand2["vec"], "body": temporal_hand2["body"]} if temporal_hand2 else None
        ),
    }


@router.get("/my-recordings")
async def my_recordings(current_user: dict = Depends(get_current_user)):
    """Todas as gravações do participante, para a Biblioteca agrupar por gesto."""
    rows = await db.fetch(
        """
        SELECT id, gesture_name, created_at, hand_ratio, pose_ratio, hand2_ratio, source,
               jsonb_array_length(frames) AS n_frames
        FROM gesture_recordings
        WHERE user_id = $1
        ORDER BY gesture_name ASC, created_at DESC
        """,
        current_user["user_id"],
    )
    return [
        {
            "id": str(r["id"]),
            "gesture_name": r["gesture_name"],
            "created_at": r["created_at"].isoformat(),
            "hand_ratio": r["hand_ratio"],
            "pose_ratio": r["pose_ratio"],
            "hand2_ratio": r["hand2_ratio"],
            "source": r["source"],
            "n_frames": r["n_frames"],
        }
        for r in rows
    ]


@router.get("/{name}/recordings")
async def list_recordings(name: str, current_user: dict = Depends(get_current_user)):
    """Lista as gravações do próprio participante para um gesto (para a Biblioteca)."""
    gesture_name = name.strip().upper()
    rows = await db.fetch(
        """
        SELECT id, created_at, hand_ratio, pose_ratio, hand2_ratio, source,
               jsonb_array_length(frames) AS n_frames
        FROM gesture_recordings
        WHERE user_id = $1 AND gesture_name = $2
        ORDER BY created_at DESC
        """,
        current_user["user_id"], gesture_name,
    )
    return [
        {
            "id": str(r["id"]),
            "created_at": r["created_at"].isoformat(),
            "hand_ratio": r["hand_ratio"],
            "pose_ratio": r["pose_ratio"],
            "hand2_ratio": r["hand2_ratio"],
            "source": r["source"],
            "n_frames": r["n_frames"],
        }
        for r in rows
    ]


@recordings_router.delete("/recordings/{rec_id}")
async def delete_recording(rec_id: str, current_user: dict = Depends(get_current_user)):
    """Apaga uma única gravação, apenas a do próprio participante."""
    rows = await db.fetch(
        "DELETE FROM gesture_recordings WHERE id = $1 AND user_id = $2 RETURNING id",
        rec_id, current_user["user_id"],
    )
    if not rows:
        raise HTTPException(404, "Gravação não encontrada")
    return {"ok": True}

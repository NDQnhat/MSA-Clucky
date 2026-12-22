import asyncio
import re
from typing import Any

from app.config import get_settings
from app.db.postgres import _connect
from app.rag.embeddings import embed_text
from app.schemas import Locale


def _escape_ilike(text: str) -> str:
    return text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _vector_search_sync(
    vec_literal: str,
    lang: Locale,
    top_k: int,
    min_similarity: float,
) -> list[dict[str, Any]]:
    with _connect() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT source_type, source_id, lang, content, metadata,
                       1 - (embedding <=> %s::vector) AS score
                FROM ai_service.knowledge_chunks
                WHERE lang = %s
                  AND embedding IS NOT NULL
                  AND (1 - (embedding <=> %s::vector)) >= %s
                ORDER BY embedding <=> %s::vector ASC
                LIMIT %s
                """,
                (vec_literal, lang, vec_literal, min_similarity, vec_literal, top_k),
            )
            return list(cur.fetchall())


_STOP_WORDS = {
    "của", "cho", "với", "những", "các", "một", "nào", "này", "kia", "đây", "đó",
    "tôi", "mình", "bạn", "em", "anh", "chị", "muốn", "cần", "và", "hay", "hoặc",
    "thì", "là", "có", "không", "được", "làm", "sao", "như", "thế", "khi", "nếu",
    "để", "về", "tại", "trong", "ra", "vào", "đã", "đang", "sẽ", "yêu", "cầu",
    "hãy", "giúp", "xem", "biết", "hỏi", "vậy", "nhé", "ơi", "ở", "đâu",
    "the", "and", "for", "with", "what", "which", "how", "can", "you", "your",
    "want", "need", "about", "this", "that", "from", "are", "was", "were", "clucky",
}

_DOMAIN_PHRASES = (
    "hủy đơn", "hoàn tiền", "giao hàng", "tích điểm", "thanh toán",
    "đổi mật khẩu", "quên mật khẩu", "đăng nhập", "đăng ký", "tài khoản",
    "bán chạy", "khuyến mãi", "mã giảm giá", "giờ mở cửa", "chi nhánh",
    "nhận tại cửa hàng", "cancel order", "refund", "delivery", "loyalty",
    "payment", "change password", "forgot password", "sign in", "best seller",
    "opening hours", "pickup",
)


def _keyword_search_sync(
    tokens: list[str],
    phrases: list[str],
    lang: Locale,
    top_k: int,
) -> list[dict[str, Any]]:
    terms = [(tok, 1) for tok in tokens] + [(ph, 3) for ph in phrases]
    if not terms:
        return []
    conditions = " OR ".join("content ILIKE %s ESCAPE '\\'" for _ in terms)
    score_expr = " + ".join(
        f"(CASE WHEN content ILIKE %s ESCAPE '\\' THEN {weight} ELSE 0 END)"
        for _, weight in terms
    )
    patterns = [f"%{_escape_ilike(text)}%" for text, _ in terms]
    params = tuple(patterns) + (lang,) + tuple(patterns) + (top_k,)
    with _connect() as conn:
        with conn.cursor() as cur:
            cur.execute(
                f"""
                SELECT source_type, source_id, lang, content, metadata,
                       ({score_expr})::float AS score
                FROM ai_service.knowledge_chunks
                WHERE lang = %s AND ({conditions})
                ORDER BY score DESC, id ASC
                LIMIT %s
                """,
                params,
            )
            return list(cur.fetchall())


async def retrieve_knowledge(query: str, lang: Locale, top_k: int = 5) -> list[dict[str, Any]]:
    settings = get_settings()
    min_similarity = float(settings.vector_min_similarity)
    query_vec = await embed_text(query, task_type="RETRIEVAL_QUERY")
    if query_vec is not None:
        vec_lit = "[" + ",".join(f"{float(v):.6f}" for v in query_vec) + "]"
        rows = await asyncio.to_thread(_vector_search_sync, vec_lit, lang, top_k, min_similarity)
        filtered = [r for r in rows if float(r.get("score") or 0.0) >= min_similarity]
        if filtered:
            return filtered

    lowered = query.lower()
    phrases = [ph for ph in _DOMAIN_PHRASES if ph in lowered][:4]
    raw_tokens = re.findall(r"[0-9A-Za-zÀ-ỹ]{2,}", lowered)
    tokens = [tok for tok in dict.fromkeys(raw_tokens) if tok not in _STOP_WORDS][:12]
    if not tokens and not phrases:
        tokens = [query.strip()[:40]] if query.strip() else []
    return await asyncio.to_thread(_keyword_search_sync, tokens, phrases, lang, top_k)

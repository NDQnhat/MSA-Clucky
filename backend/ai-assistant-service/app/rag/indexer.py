import asyncio
import hashlib
import json
import logging
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, Optional

import httpx

from app.config import get_settings
from app.db.postgres import _connect
from app.rag.embeddings import embed_text
from app.schemas import ReindexResponse

logger = logging.getLogger("clucky.ai.indexer")
KNOWLEDGE_DIR = Path(__file__).resolve().parent.parent.parent / "knowledge"


class _HtmlStripper(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self._parts: list[str] = []
        self._ignored_depth = 0

    def handle_data(self, data: str) -> None:
        if data and self._ignored_depth == 0:
            self._parts.append(data)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, Optional[str]]]) -> None:
        if tag in {"script", "style"}:
            self._ignored_depth += 1
            return
        if self._ignored_depth == 0 and tag in {"p", "br", "li", "h1", "h2", "h3", "h4", "div", "tr"}:
            self._parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag in {"script", "style"} and self._ignored_depth > 0:
            self._ignored_depth -= 1

    def text(self) -> str:
        lines = [" ".join(line.split()) for line in "".join(self._parts).splitlines()]
        return "\n".join(line for line in lines if line)


def strip_html(html: str) -> str:
    stripper = _HtmlStripper()
    stripper.feed(html or "")
    stripper.close()
    return stripper.text()


def chunk_text(text: str, max_chars: int = 900, overlap: int = 120) -> list[str]:
    clean = (text or "").strip()
    if not clean:
        return []
    if len(clean) <= max_chars:
        return [clean]
    chunks: list[str] = []
    start = 0
    while start < len(clean):
        end = min(len(clean), start + max_chars)
        if end < len(clean):
            split_pos = clean.rfind("\n", start + max_chars // 2, end)
            if split_pos == -1:
                split_pos = clean.rfind(" ", start + max_chars // 2, end)
            if split_pos > start:
                end = split_pos
        part = clean[start:end].strip()
        if part:
            chunks.append(part)
        if end >= len(clean):
            break
        start = max(start + 1, end - overlap)
    return chunks


def _vector_literal(vec: Optional[list[float]]) -> Optional[str]:
    if not vec:
        return None
    return "[" + ",".join(f"{float(v):.6f}" for v in vec) + "]"


_REINDEX_LOCK = asyncio.Lock()


def _compute_content_digest(
    title: str,
    body: str,
    metadata: dict[str, Any],
    embedding_model: str,
    embedding_dim: int,
) -> str:
    payload = json.dumps(
        {
            "title": title,
            "body": body,
            "metadata": metadata,
            "embedding_model": embedding_model,
            "embedding_dim": embedding_dim,
        },
        sort_keys=True,
        ensure_ascii=False,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _document_has_vectors_sync(source_type: str, source_id: str, lang: str) -> bool:
    with _connect() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT COUNT(c.embedding) AS vec_cnt
                FROM ai_service.knowledge_documents d
                LEFT JOIN ai_service.knowledge_chunks c ON c.document_id = d.id
                WHERE d.source_type = %s AND d.source_id = %s AND d.lang = %s
                """,
                (source_type, source_id, lang),
            )
            row = cur.fetchone()
            return bool(row and int(row.get("vec_cnt") or 0) > 0)


def _upsert_document_sync(
    source_type: str,
    source_id: str,
    lang: str,
    title: str,
    content_hash: str,
    metadata: dict[str, Any],
    chunks_with_vecs: list[tuple[str, Optional[list[float]]]],
) -> tuple[bool, int]:
    new_vec_cnt = sum(1 for _, v in chunks_with_vecs if v is not None)
    all_embedded = new_vec_cnt == len(chunks_with_vecs)

    with _connect() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT id, content_hash
                FROM ai_service.knowledge_documents
                WHERE source_type = %s AND source_id = %s AND lang = %s
                """,
                (source_type, source_id, lang),
            )
            existing = cur.fetchone()
            if existing:
                cur.execute(
                    "SELECT COUNT(*) AS cnt, COUNT(embedding) AS vec_cnt FROM ai_service.knowledge_chunks WHERE document_id = %s",
                    (existing["id"],),
                )
                counts = cur.fetchone()
                existing_cnt = int(counts["cnt"]) if counts else 0
                existing_vec_cnt = int(counts["vec_cnt"]) if counts else 0
                if existing_vec_cnt > 0 and not all_embedded:
                    # Do not wipe existing vectors to NULL on partial/transient embedding failure.
                    return False, 0
                if existing["content_hash"] == content_hash and existing_cnt > 0 and (
                    new_vec_cnt == 0 or existing_vec_cnt >= existing_cnt
                ):
                    return False, 0

            cur.execute(
                """
                INSERT INTO ai_service.knowledge_documents (source_type, source_id, lang, content_hash, title, metadata, updated_at)
                VALUES (%s, %s, %s, %s, %s, %s::jsonb, now())
                ON CONFLICT (source_type, source_id, lang)
                DO UPDATE SET content_hash = EXCLUDED.content_hash,
                              title = EXCLUDED.title,
                              metadata = EXCLUDED.metadata,
                              updated_at = now()
                RETURNING id
                """,
                (source_type, source_id, lang, content_hash, title, json.dumps(metadata, ensure_ascii=False)),
            )
            doc_id = cur.fetchone()["id"]
            cur.execute("DELETE FROM ai_service.knowledge_chunks WHERE document_id = %s", (doc_id,))

            for idx, (chunk_body, vec) in enumerate(chunks_with_vecs):
                vec_lit = _vector_literal(vec)
                cur.execute(
                    """
                    INSERT INTO ai_service.knowledge_chunks
                        (document_id, chunk_index, source_type, source_id, lang, content, embedding, metadata)
                    VALUES (%s, %s, %s, %s, %s, %s, %s::vector, %s::jsonb)
                    """,
                    (
                        doc_id,
                        idx,
                        source_type,
                        source_id,
                        lang,
                        chunk_body,
                        vec_lit,
                        json.dumps(metadata, ensure_ascii=False),
                    ),
                )
        conn.commit()
    return True, len(chunks_with_vecs)


def _document_unchanged_sync(
    source_type: str,
    source_id: str,
    lang: str,
    content_hash: str,
    require_embeddings: bool = False,
) -> bool:
    with _connect() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT d.content_hash,
                       COUNT(c.id) AS chunk_cnt,
                       COUNT(c.embedding) AS vec_cnt
                FROM ai_service.knowledge_documents d
                LEFT JOIN ai_service.knowledge_chunks c ON c.document_id = d.id
                WHERE d.source_type = %s AND d.source_id = %s AND d.lang = %s
                GROUP BY d.id
                """,
                (source_type, source_id, lang),
            )
            row = cur.fetchone()
            if not row or row.get("content_hash") != content_hash:
                return False
            chunk_cnt = int(row.get("chunk_cnt") or 0)
            vec_cnt = int(row.get("vec_cnt") or 0)
            if chunk_cnt == 0:
                return False
            if require_embeddings and vec_cnt < chunk_cnt:
                return False
            return True


def _prune_stale_docs_sync(
    source_types: tuple[str, ...],
    active_keys: set[tuple[str, str, str]],
    source_id_filter: Optional[str] = None,
) -> int:
    if not source_types:
        return 0
    with _connect() as conn:
        with conn.cursor() as cur:
            if source_id_filter is not None:
                cur.execute(
                    """
                    SELECT id, source_type, source_id, lang
                    FROM ai_service.knowledge_documents
                    WHERE source_type = ANY(%s) AND source_id = %s
                    """,
                    (list(source_types), source_id_filter),
                )
            else:
                cur.execute(
                    """
                    SELECT id, source_type, source_id, lang
                    FROM ai_service.knowledge_documents
                    WHERE source_type = ANY(%s)
                    """,
                    (list(source_types),),
                )
            rows = cur.fetchall()
            stale_ids = [
                r["id"] for r in rows
                if (r["source_type"], r["source_id"], r["lang"]) not in active_keys
            ]
            if stale_ids:
                cur.execute(
                    "DELETE FROM ai_service.knowledge_documents WHERE id = ANY(%s)",
                    (stale_ids,),
                )
        conn.commit()
    return len(stale_ids)


def _prune_stale_menu_docs_sync(active_keys: set[tuple[str, str, str]]) -> int:
    return _prune_stale_docs_sync(("MENU_PRODUCT", "MENU_COMBO"), active_keys)


async def _index_single_document(
    source_type: str,
    source_id: str,
    lang: str,
    title: str,
    body: str,
    metadata: dict[str, Any],
    force: bool = False,
) -> tuple[bool, int, int, Optional[str]]:
    settings = get_settings()
    digest = _compute_content_digest(
        title=title,
        body=body,
        metadata=metadata,
        embedding_model=settings.embedding_model,
        embedding_dim=settings.embedding_dim,
    )
    require_embeddings = settings.llm_configured
    if not force:
        unchanged = await asyncio.to_thread(
            _document_unchanged_sync, source_type, source_id, lang, digest, require_embeddings
        )
        if unchanged:
            return False, 0, 0, None
    chunks = chunk_text(body)
    if not chunks:
        return False, 0, 0, None

    chunks_with_vecs: list[tuple[str, Optional[list[float]]]] = []
    embedded_count = 0
    for c in chunks:
        vec = await embed_text(c, task_type="RETRIEVAL_DOCUMENT")
        if vec is not None:
            embedded_count += 1
        chunks_with_vecs.append((c, vec))

    if require_embeddings and embedded_count < len(chunks):
        has_existing_vecs = await asyncio.to_thread(
            _document_has_vectors_sync, source_type, source_id, lang
        )
        if has_existing_vecs:
            logger.warning(
                "Keeping existing vectors for %s:%s (%s): incomplete embeddings (%d/%d).",
                source_type,
                source_id,
                lang,
                embedded_count,
                len(chunks),
            )
            return False, 0, 0, f"embedding_incomplete:{source_type}:{source_id}:{lang}"

    updated, inserted_chunks = await asyncio.to_thread(
        _upsert_document_sync, source_type, source_id, lang, title, digest, metadata, chunks_with_vecs
    )
    return updated, inserted_chunks, embedded_count if updated else 0, None


async def _collect_knowledge_base_docs() -> list[dict[str, Any]]:
    docs: list[dict[str, Any]] = []
    for lang in ("vi", "en"):
        lang_dir = KNOWLEDGE_DIR / lang
        if not lang_dir.exists():
            continue
        for md_file in sorted(lang_dir.glob("*.md")):
            text = md_file.read_text(encoding="utf-8").strip()
            if not text:
                continue
            first_line = text.splitlines()[0].lstrip("# ").strip()
            docs.append({
                "source_type": "KNOWLEDGE_BASE",
                "source_id": md_file.stem,
                "lang": lang,
                "title": first_line or md_file.stem,
                "body": text,
                "metadata": {"file": md_file.name},
            })
    return docs


async def _collect_menu_docs(skipped: list[str]) -> list[dict[str, Any]]:
    settings = get_settings()
    docs: list[dict[str, Any]] = []
    timeout = httpx.Timeout(settings.http_timeout_seconds)

    async with httpx.AsyncClient(timeout=timeout) as client:
        for lang in ("vi", "en"):
            try:
                prod_resp = await client.get(
                    f"{settings.catalog_service_url}/api/catalog/products",
                    params={"activeOnly": "true", "lang": lang},
                )
                prod_resp.raise_for_status()
                products = prod_resp.json()
                if isinstance(products, dict):
                    products = products.get("content", [])
                for p in products:
                    tags = ", ".join(p.get("tags") or [])
                    opts = "; ".join(
                        f"{g.get('name')}: {', '.join(c.get('name', '') for c in (g.get('choices') or []))}"
                        for g in (p.get("options") or [])
                    )
                    tops = ", ".join(
                        f"{t.get('name')} (+{t.get('price', 0)} VND)" for t in (p.get("toppings") or [])
                    )
                    if lang == "vi":
                        body = (
                            f"Món ăn Clucky: {p.get('name')}\n"
                            f"Danh mục: {p.get('categoryName')}\n"
                            f"Mô tả: {p.get('description')}\n"
                            f"Giá gốc: {p.get('basePrice')} VND | Calo: {p.get('kcal')} kcal | Độ cay: {p.get('spicyLevel')}/3\n"
                            f"Tags: {tags or 'không'}\n"
                            f"Tùy chọn: {opts or 'không'}\n"
                            f"Topping thêm: {tops or 'không'}"
                        )
                    else:
                        body = (
                            f"Clucky Dish: {p.get('name')}\n"
                            f"Category: {p.get('categoryName')}\n"
                            f"Description: {p.get('description')}\n"
                            f"Base price: {p.get('basePrice')} VND | Calories: {p.get('kcal')} kcal | Spice level: {p.get('spicyLevel')}/3\n"
                            f"Tags: {tags or 'none'}\n"
                            f"Options: {opts or 'none'}\n"
                            f"Toppings: {tops or 'none'}"
                        )
                    docs.append({
                        "source_type": "MENU_PRODUCT",
                        "source_id": str(p.get("id")),
                        "lang": lang,
                        "title": str(p.get("name") or f"Product #{p.get('id')}"),
                        "body": body,
                        "metadata": {"productId": p.get("id"), "slug": p.get("slug"), "tags": p.get("tags") or []},
                    })
            except Exception as exc:
                logger.warning("Failed to fetch catalog products (%s): %s", lang, exc)
                skipped.append(f"catalog_products_{lang}: {type(exc).__name__}")

            try:
                combo_resp = await client.get(
                    f"{settings.catalog_service_url}/api/catalog/combos",
                    params={"activeOnly": "true", "lang": lang},
                )
                combo_resp.raise_for_status()
                for c in combo_resp.json():
                    parts = ", ".join(
                        f"{it.get('quantity', 1)}x {it.get('productName')}" for it in (c.get("items") or [])
                    )
                    if lang == "vi":
                        body = (
                            f"Combo Clucky: {c.get('name')}\n"
                            f"Mô tả: {c.get('description')}\n"
                            f"Giá combo: {c.get('comboPrice')} VND\n"
                            f"Gồm các món: {parts}"
                        )
                    else:
                        body = (
                            f"Clucky Combo: {c.get('name')}\n"
                            f"Description: {c.get('description')}\n"
                            f"Combo price: {c.get('comboPrice')} VND\n"
                            f"Includes: {parts}"
                        )
                    docs.append({
                        "source_type": "MENU_COMBO",
                        "source_id": str(c.get("id")),
                        "lang": lang,
                        "title": str(c.get("name") or f"Combo #{c.get('id')}"),
                        "body": body,
                        "metadata": {"comboId": c.get("id"), "slug": f"combo-{c.get('id')}"},
                    })
            except Exception as exc:
                logger.warning("Failed to fetch catalog combos (%s): %s", lang, exc)
                skipped.append(f"catalog_combos_{lang}: {type(exc).__name__}")
    return docs


async def _collect_legal_docs(skipped: list[str]) -> list[dict[str, Any]]:
    settings = get_settings()
    docs: list[dict[str, Any]] = []
    timeout = httpx.Timeout(settings.http_timeout_seconds)

    async with httpx.AsyncClient(timeout=timeout) as client:
        for doc_type in ("TERMS_OF_SERVICE", "PRIVACY_POLICY"):
            try:
                resp = await client.get(f"{settings.identity_service_url}/api/legal/public/{doc_type}")
                if resp.status_code == 404:
                    skipped.append(f"legal_{doc_type}: not_published")
                    continue
                resp.raise_for_status()
                payload = resp.json()
                for lang, title_key, html_key in (("vi", "titleVi", "htmlVi"), ("en", "titleEn", "htmlEn")):
                    title = payload.get(title_key) or doc_type
                    plain = strip_html(payload.get(html_key) or "")
                    if plain:
                        docs.append({
                            "source_type": "LEGAL",
                            "source_id": doc_type,
                            "lang": lang,
                            "title": title,
                            "body": f"{title}\n\n{plain}",
                            "metadata": {"version": payload.get("version"), "publishedAt": payload.get("publishedAt")},
                        })
            except Exception as exc:
                logger.warning("Failed to fetch legal doc (%s): %s", doc_type, exc)
                skipped.append(f"legal_{doc_type}: {type(exc).__name__}")
    return docs


def is_reindex_running() -> bool:
    return _REINDEX_LOCK.locked()


async def run_reindex(force: bool = False) -> ReindexResponse:
    async with _REINDEX_LOCK:
        skipped: list[str] = []
        all_docs: list[dict[str, Any]] = []
        kb_docs = await _collect_knowledge_base_docs()
        all_docs.extend(kb_docs)
        menu_docs = await _collect_menu_docs(skipped)
        all_docs.extend(menu_docs)
        legal_docs = await _collect_legal_docs(skipped)
        all_docs.extend(legal_docs)

        docs_indexed = 0
        chunks_indexed = 0
        embeddings_generated = 0

        for doc in all_docs:
            updated, chunks_count, emb_count, skip_reason = await _index_single_document(
                source_type=doc["source_type"],
                source_id=doc["source_id"],
                lang=doc["lang"],
                title=doc["title"],
                body=doc["body"],
                metadata=doc["metadata"],
                force=force,
            )
            if skip_reason:
                skipped.append(skip_reason)
            if updated:
                docs_indexed += 1
                chunks_indexed += chunks_count
                embeddings_generated += emb_count

        if kb_docs:
            active_kb_keys = {(d["source_type"], d["source_id"], d["lang"]) for d in kb_docs}
            pruned_kb = await asyncio.to_thread(_prune_stale_docs_sync, ("KNOWLEDGE_BASE",), active_kb_keys)
            if pruned_kb:
                logger.info("Pruned %d stale knowledge-base RAG documents.", pruned_kb)

        if menu_docs and not any(s.startswith("catalog_") for s in skipped):
            active_menu_keys = {(d["source_type"], d["source_id"], d["lang"]) for d in menu_docs}
            pruned = await asyncio.to_thread(_prune_stale_menu_docs_sync, active_menu_keys)
            if pruned:
                logger.info("Pruned %d stale menu RAG documents.", pruned)

        for doc_type in ("TERMS_OF_SERVICE", "PRIVACY_POLICY"):
            doc_skipped = any(
                s.startswith(f"legal_{doc_type}:") and not s.endswith("not_published")
                for s in skipped
            )
            if not doc_skipped:
                active_legal_keys = {
                    (d["source_type"], d["source_id"], d["lang"])
                    for d in legal_docs
                    if d["source_id"] == doc_type
                }
                pruned_legal = await asyncio.to_thread(
                    _prune_stale_docs_sync, ("LEGAL",), active_legal_keys, doc_type
                )
                if pruned_legal:
                    logger.info("Pruned %d stale legal RAG documents for %s.", pruned_legal, doc_type)

        if skipped:
            logger.warning("Reindex skipped reasons (%d): %s", len(skipped), "; ".join(skipped))

        logger.info(
            "Reindex complete: docs=%d chunks=%d embeddings=%d skipped=%d",
            docs_indexed,
            chunks_indexed,
            embeddings_generated,
            len(skipped),
        )
        return ReindexResponse(
            status="OK",
            documentsIndexed=docs_indexed,
            chunksIndexed=chunks_indexed,
            embeddingsGenerated=embeddings_generated,
            skippedReasons=skipped,
        )

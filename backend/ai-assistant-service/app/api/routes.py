import uuid
from typing import Optional
from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response, status

from app.config import get_settings
from app.db.postgres import db_health
from app.llm.orchestrator import (
    clear_history,
    handle_chat,
    load_history,
    validate_session_identifier,
)
from app.rag.indexer import is_reindex_running, run_reindex
from app.schemas import ChatRequest, ChatResponse, HistoryResponse, Locale, ReindexResponse
from app.security.auth import Actor, redis_health, require_admin_actor, resolve_optional_actor
from app.security.rate_limit import enforce_rate_limit

router = APIRouter(prefix="/api/assistant", tags=["assistant"])


def _resolve_locale(req_locale: Optional[Locale], accept_language: Optional[str]) -> Locale:
    if req_locale in ("vi", "en"):
        return req_locale
    if accept_language and accept_language.strip().lower().startswith("en"):
        return "en"
    return "vi"


def _resolve_rate_limit_key(request: Request, x_clucky_client_ip: Optional[str]) -> str:
    if x_clucky_client_ip and x_clucky_client_ip.strip():
        return x_clucky_client_ip.strip()[:45]
    if request.client and request.client.host:
        return request.client.host
    return "anonymous"


def _validate_session_param(value: str, field_name: str) -> str:
    try:
        return validate_session_identifier(value, field_name)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Invalid {field_name}",
        ) from exc


def _resolve_client_key(
    request: Request,
    x_guest_session_id: Optional[str],
    x_clucky_client_ip: Optional[str],
) -> str:
    if x_guest_session_id is not None:
        raw_guest = x_guest_session_id.strip()
        if raw_guest:
            return _validate_session_param(raw_guest, "X-Guest-Session-Id")
    return _resolve_rate_limit_key(request, x_clucky_client_ip)


@router.get("/health")
async def health(response: Response) -> dict:
    settings = get_settings()
    try:
        await db_health()
        db_ok = True
    except Exception:
        db_ok = False
    redis_ok = await redis_health()
    all_ok = db_ok and redis_ok
    if not all_ok:
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
    return {
        "status": "UP" if all_ok else "DEGRADED",
        "llmConfigured": settings.llm_configured,
        "db": "UP" if db_ok else "DOWN",
        "redis": "UP" if redis_ok else "DOWN",
    }


@router.post("/chat", response_model=ChatResponse)
async def chat(
    body: ChatRequest,
    request: Request,
    actor: Actor = Depends(resolve_optional_actor),
    accept_language: Optional[str] = Header(default=None),
    x_guest_session_id: Optional[str] = Header(default=None),
    x_clucky_client_ip: Optional[str] = Header(default=None),
) -> ChatResponse:
    rate_limit_key = _resolve_rate_limit_key(request, x_clucky_client_ip)
    await enforce_rate_limit(actor, rate_limit_key)
    client_key = _resolve_client_key(request, x_guest_session_id, x_clucky_client_ip)

    locale = _resolve_locale(body.locale, accept_language)
    if body.sessionId is not None and body.sessionId.strip():
        session_id = _validate_session_param(body.sessionId, "sessionId")
    else:
        session_id = str(uuid.uuid4())
    return await handle_chat(
        message=body.message,
        locale=locale,
        session_id=session_id,
        store_id=body.storeId,
        actor=actor,
        client_key=client_key,
    )


@router.get("/history", response_model=HistoryResponse)
async def get_history(
    request: Request,
    sessionId: str = Query(..., min_length=1, max_length=128),
    actor: Actor = Depends(resolve_optional_actor),
    x_guest_session_id: Optional[str] = Header(default=None),
    x_clucky_client_ip: Optional[str] = Header(default=None),
) -> HistoryResponse:
    rate_limit_key = _resolve_rate_limit_key(request, x_clucky_client_ip)
    await enforce_rate_limit(actor, rate_limit_key)
    client_key = _resolve_client_key(request, x_guest_session_id, x_clucky_client_ip)
    safe_session_id = _validate_session_param(sessionId, "sessionId")
    messages = await load_history(actor, client_key, safe_session_id)
    return HistoryResponse(sessionId=safe_session_id, messages=messages)


@router.delete("/history")
async def delete_history(
    request: Request,
    sessionId: str = Query(..., min_length=1, max_length=128),
    actor: Actor = Depends(resolve_optional_actor),
    x_guest_session_id: Optional[str] = Header(default=None),
    x_clucky_client_ip: Optional[str] = Header(default=None),
) -> dict:
    rate_limit_key = _resolve_rate_limit_key(request, x_clucky_client_ip)
    await enforce_rate_limit(actor, rate_limit_key)
    client_key = _resolve_client_key(request, x_guest_session_id, x_clucky_client_ip)
    safe_session_id = _validate_session_param(sessionId, "sessionId")
    await clear_history(actor, client_key, safe_session_id)
    return {"cleared": True}


@router.post("/admin/reindex", response_model=ReindexResponse)
async def admin_reindex(
    request: Request,
    force: bool = Query(default=False),
    actor: Actor = Depends(require_admin_actor),
    x_clucky_client_ip: Optional[str] = Header(default=None),
) -> ReindexResponse:
    rate_limit_key = _resolve_rate_limit_key(request, x_clucky_client_ip)
    await enforce_rate_limit(actor, rate_limit_key)
    if is_reindex_running():
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Reindex already in progress",
        )
    return await run_reindex(force=force)

import asyncio
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI, Response, status

from app.api.routes import router
from app.config import get_settings
from app.db.postgres import bootstrap_schema, close_pool, db_health
from app.rag.indexer import run_reindex
from app.security.auth import close_redis, redis_health

logging.basicConfig(
    level=logging.INFO,
    format="%(levelname)s [service=ai-assistant-service] %(name)s: %(message)s",
)
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)
logger = logging.getLogger("clucky.ai.main")


async def _initial_index_task() -> None:
    # Allow peer Java services (catalog/identity) a short window to become ready on cold start.
    for attempt in range(8):
        try:
            result = await run_reindex(force=False)
            catalog_skipped = any(s.startswith("catalog_") for s in result.skippedReasons)
            if not catalog_skipped:
                return
        except Exception as exc:
            logger.warning("Startup index attempt %d failed: %s", attempt + 1, exc)
        await asyncio.sleep(15)


@asynccontextmanager
async def lifespan(_: FastAPI):
    get_settings().validate_runtime_secrets()
    await bootstrap_schema()
    task = asyncio.create_task(_initial_index_task())
    try:
        yield
    finally:
        task.cancel()
        try:
            await task
        except (asyncio.CancelledError, Exception):
            pass
        await asyncio.to_thread(close_pool)
        await close_redis()


app = FastAPI(
    title="Clucky AI Assistant Service",
    version="1.0.0",
    docs_url=None,
    redoc_url=None,
    lifespan=lifespan,
)
app.include_router(router)


@app.get("/actuator/health")
async def actuator_health(response: Response) -> dict:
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
        "components": {
            "db": {"status": "UP" if db_ok else "DOWN"},
            "redis": {"status": "UP" if redis_ok else "DOWN"},
        },
    }

import asyncio
import logging
import queue
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import psycopg
from psycopg.rows import dict_row

from app.config import get_settings

logger = logging.getLogger("clucky.ai.db")
SQL_INIT_PATH = Path(__file__).resolve().parent.parent.parent / "sql" / "init_ai_service.sql"
_MAX_POOL_SIZE = 8
_POOL_ACQUIRE_TIMEOUT_SECONDS = 10.0
_POOL: "queue.LifoQueue[psycopg.Connection]" = queue.LifoQueue(maxsize=_MAX_POOL_SIZE)
_POOL_SEMAPHORE = threading.BoundedSemaphore(_MAX_POOL_SIZE)


def _new_connection() -> psycopg.Connection:
    settings = get_settings()
    return psycopg.connect(
        host=settings.postgres_host,
        port=settings.postgres_port,
        user=settings.postgres_user,
        password=settings.postgres_password,
        dbname=settings.db_name,
        row_factory=dict_row,
        connect_timeout=5,
    )


def _close_quietly(conn: psycopg.Connection) -> None:
    try:
        if not conn.closed:
            conn.close()
    except Exception:
        pass


def _is_connection_alive(conn: psycopg.Connection) -> bool:
    if conn.closed:
        return False
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT 1")
        if conn.info.transaction_status != psycopg.pq.TransactionStatus.IDLE:
            conn.rollback()
        return True
    except Exception:
        return False


def close_pool() -> None:
    while True:
        try:
            conn = _POOL.get_nowait()
        except queue.Empty:
            break
        _close_quietly(conn)


@contextmanager
def _connect():
    acquired = _POOL_SEMAPHORE.acquire(timeout=_POOL_ACQUIRE_TIMEOUT_SECONDS)
    if not acquired:
        raise TimeoutError("Database connection pool exhausted")
    conn = None
    try:
        while not _POOL.empty():
            try:
                candidate = _POOL.get_nowait()
            except queue.Empty:
                break
            if _is_connection_alive(candidate):
                conn = candidate
                break
            _close_quietly(candidate)
        if conn is None:
            conn = _new_connection()
        yield conn
    except Exception:
        if conn is not None:
            try:
                if not conn.closed:
                    conn.rollback()
            except Exception:
                _close_quietly(conn)
                conn = None
        raise
    finally:
        if conn is not None:
            if not conn.closed:
                try:
                    if conn.info.transaction_status != psycopg.pq.TransactionStatus.IDLE:
                        conn.rollback()
                    _POOL.put_nowait(conn)
                except Exception:
                    _close_quietly(conn)
            else:
                _close_quietly(conn)
        _POOL_SEMAPHORE.release()


def bootstrap_schema_sync() -> None:
    sql_text = SQL_INIT_PATH.read_text(encoding="utf-8")
    with _connect() as conn:
        with conn.cursor() as cur:
            cur.execute(sql_text)
        conn.commit()
    logger.info("Bootstrapped ai_service schema and pgvector extension.")


async def bootstrap_schema() -> None:
    await asyncio.to_thread(bootstrap_schema_sync)


def db_health_sync() -> dict[str, Any]:
    with _connect() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT extversion FROM pg_extension WHERE extname = 'vector'")
            ext_row = cur.fetchone()
            cur.execute("SELECT COUNT(*) AS cnt FROM ai_service.knowledge_chunks")
            chunk_row = cur.fetchone()
            cur.execute("SELECT COUNT(*) AS cnt FROM ai_service.knowledge_chunks WHERE embedding IS NOT NULL")
            vec_row = cur.fetchone()
    return {
        "pgvectorVersion": ext_row["extversion"] if ext_row else None,
        "indexedChunks": int(chunk_row["cnt"]) if chunk_row else 0,
        "embeddedChunks": int(vec_row["cnt"]) if vec_row else 0,
    }


async def db_health() -> dict[str, Any]:
    return await asyncio.to_thread(db_health_sync)


def execute_sync(query: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
    with _connect() as conn:
        with conn.cursor() as cur:
            cur.execute(query, params)
            rows = cur.fetchall() if cur.description else []
        conn.commit()
    return list(rows)


async def execute(query: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
    return await asyncio.to_thread(execute_sync, query, params)

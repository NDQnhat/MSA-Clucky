import hashlib
import threading
import time
from fastapi import HTTPException, status

from app.config import get_settings
from app.security.auth import Actor, get_redis

_RATE_LIMIT_LUA = """
local current = redis.call('INCR', KEYS[1])
if current == 1 then
    redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return current
"""

_WINDOW_TTL_MS = 90_000
_MAX_LOCAL_KEYS = 2048
_FALLBACK_PER_MIN = 5
_LOCAL_LOCK = threading.Lock()
_LOCAL_BUCKETS: dict[str, tuple[int, int]] = {}


def _enforce_local_fallback(identity: str, bucket: int, limit: int) -> None:
    fallback_limit = max(1, min(limit, _FALLBACK_PER_MIN))
    with _LOCAL_LOCK:
        stale_keys = [k for k, (b, _) in _LOCAL_BUCKETS.items() if b < bucket]
        for k in stale_keys:
            _LOCAL_BUCKETS.pop(k, None)

        entry = _LOCAL_BUCKETS.get(identity)
        if entry is None:
            if len(_LOCAL_BUCKETS) >= _MAX_LOCAL_KEYS:
                raise HTTPException(
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                    detail="Assistant rate limiter temporarily unavailable.",
                )
            count = 1
        elif entry[0] != bucket:
            count = 1
        else:
            count = entry[1] + 1

        _LOCAL_BUCKETS[identity] = (bucket, count)

    if count > fallback_limit:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many assistant requests. Please try again in a minute.",
        )


async def enforce_rate_limit(actor: Actor, client_key: str) -> None:
    settings = get_settings()
    limit = settings.rate_limit_user_per_min if actor.is_authenticated else settings.rate_limit_guest_per_min
    if actor.is_authenticated:
        identity = f"user:{actor.user_id}"
    else:
        client_hash = hashlib.sha256((client_key or "").encode("utf-8")).hexdigest()
        identity = f"guest:{client_hash}"
    bucket = int(time.time() // 60)
    redis_key = f"ai:ratelimit:{identity}:{bucket}"

    try:
        r = get_redis()
        count = int(await r.eval(_RATE_LIMIT_LUA, 1, redis_key, _WINDOW_TTL_MS))
        if count > limit:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="Too many assistant requests. Please try again in a minute.",
            )
    except HTTPException:
        raise
    except Exception:
        # Bounded local fallback prevents unlimited bypass when Redis is unavailable.
        _enforce_local_fallback(identity, bucket, limit)

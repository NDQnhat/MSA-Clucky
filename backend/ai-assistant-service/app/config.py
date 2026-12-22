from functools import lru_cache
from pydantic import model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

_WEAK_SECRET_MARKERS = (
    "change-me",
    "replace-",
    "example",
    "placeholder",
    "clucky-dev-secret",
)


def validate_jwt_secret(secret: str) -> None:
    value = (secret or "").strip()
    if len(value.encode("utf-8")) < 32:
        raise ValueError("JWT_SECRET must be at least 32 bytes")
    lowered = value.lower()
    for marker in _WEAK_SECRET_MARKERS:
        if marker in lowered:
            raise ValueError(f"JWT_SECRET must not contain placeholder or dev secret marker: {marker}")


def validate_postgres_password(password: str) -> None:
    value = (password or "").strip()
    if not value:
        raise ValueError("POSTGRES_PASSWORD must be configured")
    lowered = value.lower()
    for marker in _WEAK_SECRET_MARKERS:
        if marker in lowered:
            raise ValueError(f"POSTGRES_PASSWORD must not contain placeholder or dev secret marker: {marker}")


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    environment: str = "production"
    server_port: int = 8080

    postgres_host: str = "postgres"
    postgres_port: int = 5432
    postgres_user: str = "clucky"
    postgres_password: str = ""
    db_name: str = "clucky"

    redis_host: str = "redis"
    redis_port: int = 6379
    redis_password: str = ""

    jwt_secret: str = ""
    jwt_issuer: str = "clucky-identity"
    jwt_audience: str = "clucky-api"

    catalog_service_url: str = "http://catalog-store-service:8080"
    review_report_service_url: str = "http://review-report-service:8080"
    promotion_service_url: str = "http://promotion-loyalty-service:8080"
    cart_order_service_url: str = "http://cart-order-service:8080"
    identity_service_url: str = "http://identity-service:8080"

    llm_provider: str = "gemini"
    llm_api_key: str = ""
    llm_model: str = "gemini-3.5-flash-lite"
    embedding_model: str = "gemini-embedding-001"
    llm_base_url: str = ""
    llm_timeout_seconds: float = 20.0
    http_timeout_seconds: float = 5.0

    rate_limit_guest_per_min: int = 20
    rate_limit_user_per_min: int = 30
    max_input_chars: int = 800
    max_history_turns: int = 10
    history_ttl_seconds: int = 86400
    guest_history_ttl_seconds: int = 3600
    max_history_bytes: int = 16384
    embedding_dim: int = 768
    vector_min_similarity: float = 0.35

    def validate_runtime_secrets(self) -> None:
        validate_postgres_password(self.postgres_password)
        validate_jwt_secret(self.jwt_secret)

    @model_validator(mode="after")
    def _validate_secrets(self) -> "Settings":
        is_test_env = self.environment.strip().lower() == "test"
        if not is_test_env:
            self.validate_runtime_secrets()
        else:
            if self.postgres_password:
                validate_postgres_password(self.postgres_password)
            if self.jwt_secret:
                validate_jwt_secret(self.jwt_secret)
        return self

    @property
    def postgres_dsn(self) -> str:
        return (
            f"postgresql://{self.postgres_user}:{self.postgres_password}"
            f"@{self.postgres_host}:{self.postgres_port}/{self.db_name}"
        )

    @property
    def llm_configured(self) -> bool:
        key = (self.llm_api_key or "").strip()
        return bool(key) and not key.startswith("replace-") and not key.startswith("change-")


@lru_cache
def get_settings() -> Settings:
    return Settings()

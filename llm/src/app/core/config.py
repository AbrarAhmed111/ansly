"""
Application Configuration.
Loads validated environment variables with sensible defaults using Pydantic Settings.

Provider API keys are not declared here: the gateway discovers any number of
numbered keys (e.g. GROQ_API_KEY1..N) through `Settings.lookup`.
"""

import os
from functools import lru_cache
from typing import List, Optional

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Global configuration settings."""

    # Application
    APP_NAME: str = "Ansly LLM"
    ENVIRONMENT: str = "development"
    LOG_LEVEL: str = "INFO"
    # One structured timing line per API request (DB/LLM calls, tokens, cache hits; never user content).
    PERF_LOG: bool = True
    HOST: str = "0.0.0.0"
    PORT: int = 8000

    # CORS Whitelist (comma-separated strings)
    ALLOWED_ORIGINS: str = "http://localhost:3000,http://127.0.0.1:3000"

    # Supabase
    SUPABASE_URL: str = ""
    SUPABASE_PUBLISHABLE_KEY: str = ""
    # Only needed if the project still signs user JWTs with the legacy HS256 secret.
    SUPABASE_JWT_SECRET: str = ""
    # Job Discovery's shared board cache (job_boards / job_postings) is server-only: writes and reads of those
    # tables use this key, never a user's token. Discovery endpoints answer 503 until it is set.
    SUPABASE_SERVICE_ROLE_KEY: str = ""
    # Find Direct Contact: one web-search provider, tried in this order: Serper, Brave, then a self-hosted SearXNG
    # (free, no key; e.g. http://localhost:8888). Without any, contact research reads only the company's own website.
    SERPER_API_KEY: str = ""
    BRAVE_SEARCH_API_KEY: str = ""
    SEARXNG_URL: str = ""

    # Gmail sending for Leads (send-only scope). Create an OAuth "Web application" client in Google Cloud; its
    # authorized redirect URI is the web app's /settings/email/callback page.
    GOOGLE_OAUTH_CLIENT_ID: str = ""
    GOOGLE_OAUTH_CLIENT_SECRET: str = ""
    GOOGLE_OAUTH_REDIRECT_URI: str = "http://localhost:3000/settings/email/callback"
    # Encrypts stored Gmail refresh tokens (AES-256-GCM): 32 random bytes, base64. Generate with
    #   python -c "import os,base64;print(base64.b64encode(os.urandom(32)).decode())"
    # Changing it disconnects everyone (their tokens can't be decrypted); bump EMAIL_TOKEN_KEY_ID when rotating.
    EMAIL_TOKEN_ENCRYPTION_KEY: str = ""
    EMAIL_TOKEN_KEY_ID: str = "k1"

    # Answer generation
    LLM_TEMPERATURE: float = 0.4
    LLM_MAX_TOKENS: int = 2048
    JOB_DESCRIPTION_MAX_CHARS: int = 6000

    # Semantic retrieval fallback (answers/semantic.py): off unless a provider is set. "openai" or "gemini";
    # uses that provider's first API key. Vectors are EMBEDDING_DIMENSIONS long (the migration fixes 768).
    EMBEDDING_PROVIDER: str = ""
    EMBEDDING_MODEL: str = ""
    EMBEDDING_DIMENSIONS: int = 768
    # A cheaper Anthropic model for light stages (saved-answer adaptation, job analysis, review); empty = the
    # provider's main model for every stage.
    ANTHROPIC_FAST_MODEL: str = ""
    # Route simple generated answers (one technology, one degree, one past role; see answers/routing.py) to
    # ANTHROPIC_FAST_MODEL too. Off until the fast model has passed the answer quality set
    # (scripts/eval_answers.py) for your traffic.
    FAST_MODEL_SIMPLE_ANSWERS: bool = False
    # Prices for models core/pricing.py doesn't list, as JSON: {"model": {"input": .., "output": .., ...}}.
    MODEL_PRICING_JSON: str = ""
    # Write per-call usage rows after the response is sent instead of before. Off on Vercel, which may freeze
    # work after the response (the rows would be lost).
    USAGE_WRITE_BACKGROUND: bool = not os.environ.get("VERCEL")

    # Usage limits (per user)
    RATE_LIMIT_PER_MINUTE: int = 10
    DAILY_GENERATION_LIMIT: int = 1000
    # Resume tailoring runs several LLM calls, so it has its own, smaller limit.
    DAILY_TAILORING_LIMIT: int = 10
    # Run a tailoring in the background after POST /tailorings. Off on Vercel, which freezes work after the
    # response: there each status poll runs the next steps instead.
    TAILORING_BACKGROUND: bool = not os.environ.get("VERCEL")

    # Gateway
    GATEWAY_MAX_ATTEMPTS: int = 10
    GATEWAY_COOLDOWN_SECONDS: int = 60
    GATEWAY_TIMEOUT_SECONDS: float = 30.0
    GATEWAY_RETRIES: int = 0
    # Comma-separated provider names, tried in this order.
    GATEWAY_PROVIDER_ORDER: str = "gemini,groq,openai,anthropic,mistral,cerebras,cohere,openrouter"
    GATEWAY_DISABLED_PROVIDERS: str = ""

    # Provider models (keys are discovered dynamically, see gateway/providers.py)
    GEMINI_MODEL: str = "gemini-2.5-flash-lite"
    GEMINI_FALLBACK_MODEL: str = "gemini-2.5-flash"
    GROQ_MODEL: str = "openai/gpt-oss-20b"
    GROQ_FALLBACK_MODEL: str = "openai/gpt-oss-120b"
    OPENAI_MODEL: str = "gpt-4o-mini"
    OPENAI_FALLBACK_MODEL: str = ""
    ANTHROPIC_MODEL: str = "claude-opus-5-5"
    ANTHROPIC_FALLBACK_MODEL: str = ""
    ANTHROPIC_MAX_TOKENS: int = 16000
    ANTHROPIC_EFFORT: str = "medium"
    MISTRAL_MODEL: str = "mistral-small-latest"
    MISTRAL_FALLBACK_MODEL: str = ""
    CEREBRAS_MODEL: str = "qwen-3.8-27b"
    CEREBRAS_FALLBACK_MODEL: str = ""
    COHERE_MODEL: str = "command-a-03-2025"
    COHERE_FALLBACK_MODEL: str = ""
    OPENROUTER_MODEL: str = "openrouter/auto"
    OPENROUTER_FALLBACK_MODEL: str = ""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="allow",
    )

    def __repr_args__(self):
        """Never let keys or secrets reach logs or tracebacks: show declared, non-secret fields only."""
        for name in type(self).model_fields:
            if any(word in name for word in ("KEY", "SECRET", "TOKEN", "PASSWORD")):
                continue
            yield name, getattr(self, name)

    def lookup(self, name: str) -> Optional[str]:
        """
        Reads a setting that may not be declared on the model, such as a numbered
        provider key. Checks declared fields, process env, then extra .env entries.
        """
        value = getattr(self, name, None) if name in type(self).model_fields else None
        if value in (None, ""):
            value = os.environ.get(name)
        if value in (None, "") and self.model_extra:
            value = self.model_extra.get(name) or self.model_extra.get(name.lower())
        if value is None:
            return None
        value = str(value).strip()
        return value or None

    @property
    def allowed_origins_list(self) -> List[str]:
        """Convert comma-separated origins string into a trimmed list."""
        if not self.ALLOWED_ORIGINS:
            return ["*"]
        return [origin.strip() for origin in self.ALLOWED_ORIGINS.split(",") if origin.strip()]

    @property
    def provider_order(self) -> List[str]:
        disabled = {p.strip().lower() for p in self.GATEWAY_DISABLED_PROVIDERS.split(",") if p.strip()}
        order = [p.strip().lower() for p in self.GATEWAY_PROVIDER_ORDER.split(",") if p.strip()]
        return [p for p in order if p not in disabled]


@lru_cache()
def get_settings() -> Settings:
    """Singleton getter for cached configuration settings."""
    return Settings()

"""
All environment variable settings are automatically passed to the services
via the “env_file” in Docker Compose
"""


from functools import cached_property
from pathlib import Path

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy import URL


class DatabaseSettings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file_encoding="utf-8",
        env_file=".env",
        extra="ignore",
        frozen=True,
        env_prefix="POSTGRES_"
    )

    USER: str
    PASSWORD: SecretStr
    HOST: str
    PORT: int = 5432
    NAME: str = Field(validation_alias="POSTGRES_DB")

    ENGINE_POOL_SIZE: int = 10
    ENGINE_MAX_OVERFLOW: int = 20
    ENGINE_POOL_PING: bool = False
    ENGINE_POOL_RECYCLE: int = 3600
    ENGINE_POOL_TIMEOUT: int = 30

    @property
    def DATABASE_URL(self) -> URL: # add db validator
        return URL.create(
            drivername="postgresql+asyncpg",
            username=self.USER,
            password=self.PASSWORD.get_secret_value(),
            host=self.HOST,
            port=self.PORT,
            database=self.NAME
        )


class StorageSettings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file_encoding="utf-8",
        extra="ignore",
        frozen=True,
        env_prefix="S3_"
    )

    ENDPOINT_URL: str
    ACCESS_KEY: str
    SECRET_KEY: SecretStr
    BUCKET: str
    REGION: str


class Settings:
    @cached_property
    def postgres(self) -> DatabaseSettings:
        return DatabaseSettings()

    @cached_property
    def s3(self) -> StorageSettings:
        return StorageSettings()


settings = Settings()

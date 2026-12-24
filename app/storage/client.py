import boto3
from botocore.config import Config

from contextlib import closing
from typing import Any

from app.core.config import settings


def create_s3_client():
    return boto3.session.Session().client(
        service_name="s3",
        endpoint_url=settings.s3.ENDPOINT_URL,
        aws_access_key_id=settings.s3.ACCESS_KEY,
        aws_secret_access_key=settings.s3.SECRET_KEY.get_secret_value(),
        region_name=settings.s3.REGION,
        config=Config(
            signature_version="s3v4",
            s3={"addressing_style": "path"},
            connect_timeout=5,
            read_timeout=60,
        ),
    )


def upload_bytes(
    client: Any,
    key: str,
    data: bytes,
    content_type: str = "audio/mpeg",
) -> None:
    client.put_object(
        Bucket=settings.s3.BUCKET,
        Key=key,
        Body=data,
        ContentType=content_type,
    )


def read_bytes(client: Any, key: str) -> bytes:
    response = client.get_object(
        Bucket=settings.s3.BUCKET,
        Key=key,
    )

    with closing(response["Body"]) as body:
        return body.read()


def delete_object(client: Any, key: str) -> None:
    client.delete_object(
        Bucket=settings.s3.BUCKET,
        Key=key,
    )
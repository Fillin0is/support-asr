from huggingface_hub import snapshot_download


REPO_ID = "ai-sage/GigaAM-v4"
LOCAL_DIR = "models/GigaAM-v4"
REVISION = "rnnt"

def download_model(repo_id: str, revision: str, destination: str) -> str:
    model_path = snapshot_download(
        repo_id=repo_id,
        revision=revision,
        local_dir=destination,
    )
    return model_path


if __name__ == "__main__":
    download_model(
        repo_id=REPO_ID,
        revision=REVISION,
        destination=LOCAL_DIR
    )
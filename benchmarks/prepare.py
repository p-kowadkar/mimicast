"""Fetch pinned models and check multilingual recognition on their bundled speech tests."""
import hashlib
import io
import shutil
import subprocess
import tarfile
from pathlib import Path

MODELS = Path(__file__).resolve().parent / ".local" / "models"

# Pinned for repeatability. Before updating, verify this is still current at openrouter.ai/models or the provider's docs.
SHERPA = "https://github.com/k2-fsa/sherpa-onnx/releases/download"
SENSE = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17"
SEG = "sherpa-onnx-pyannote-segmentation-3-0"
TIGER = "https://huggingface.co/JusperLee/DBS-TIGER-DnR/resolve/22da7d4cd3ea63f9365181008bff1c0d2ab6fb2b"
FILES = {
    "anime.onnx": ("https://huggingface.co/aloxaf/anime-speaker-embedding-char-onnx/resolve/"
                   "d2959296bf656cf0fd2f78ea7282a9c1cd994e9b/anime_char.onnx",
                   "4a36f0e774771e1967d70abd63cba44f97a9fedf32d065e9a3d5ea09c8299e74"),
    "speaker.onnx": (f"{SHERPA}/speaker-recongition-models/wespeaker_en_voxceleb_resnet34_LM.onnx",
                     "ce2c5db3fb2c438f1d58de35577c951bc27ea0d41ef74968de4a480a1a59e39b"),
    "segmentation.tar.bz2": (f"{SHERPA}/speaker-segmentation-models/{SEG}.tar.bz2",
                             "24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488"),
    "multilingual.tar.bz2": (f"{SHERPA}/asr-models/{SENSE}.tar.bz2",
                             "7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e"),
    "tiger/config.json": (f"{TIGER}/config.json",
                          "c7f7893323e78f9b99747a13090558a13c4f4b77383a38acb9979709fd04d1d8"),
    "tiger/model.safetensors": (f"{TIGER}/model.safetensors",
                               "3d8205743f2a6f5a6704f5d4104d7cf5bf7bf02dab2fd728da31f4c69225cadb"),
}


def verified(path, expected):
    if not path.is_file():
        return False
    with path.open("rb") as src:
        return hashlib.file_digest(src, "sha256").hexdigest() == expected


def prepare():
    for name, (url, digest) in FILES.items():
        target = MODELS / name
        if not verified(target, digest):
            target.parent.mkdir(parents=True, exist_ok=True)
            part = target.with_suffix(".part")
            subprocess.run(["curl", "-fsSL", "--retry", "2", "--max-time", "600", "-o", part, url], check=True)
            if not verified(part, digest):
                raise ValueError(f"Bad checksum for {name}")
            part.replace(target)
        print(f"Verified {name}", flush=True)

    examples = {}
    for archive, folder, files in [
        ("segmentation", SEG, {"model.onnx": "segmentation.onnx"}),
        ("multilingual", SENSE, {"model.int8.onnx": "sense.onnx", "tokens.txt": "tokens.txt"}),
    ]:
        with tarfile.open(MODELS / f"{archive}.tar.bz2", "r|bz2") as src:
            for entry in src:
                if entry.isfile() and entry.name.startswith(f"{SENSE}/test_wavs/"):
                    examples[Path(entry.name).stem] = src.extractfile(entry).read()
                if entry.isfile() and entry.name in {f"{folder}/{key}" for key in files}:
                    path = MODELS / files.pop(Path(entry.name).name)
                    with src.extractfile(entry) as data, path.open("wb") as out:
                        shutil.copyfileobj(data, out)
            if files:
                raise ValueError(f"Missing files in {archive}: {files}")

    import soundfile as sf
    from engine import Listener
    listener = Listener()
    for lang in ("ja", "ko", "en"):
        samples, rate = sf.read(io.BytesIO(examples[lang]), dtype="float32")
        if rate != 16000 or samples.ndim != 1:
            raise ValueError(f"Unexpected sample format for {lang}")
        result = listener.emotion(samples)
        print(lang, result)
        if result["language"] != lang:
            raise ValueError(f"Language check failed for {lang}")


if __name__ == "__main__":
    prepare()

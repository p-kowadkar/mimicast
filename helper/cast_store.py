"""Shared atomic storage for provider-specific casts."""
import hashlib
import json
import threading


class CastFiles:
    def __init__(self, folder):
        self.videos = folder / "casts"
        self.videos.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()

    @staticmethod
    def load(path, default):
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return default

    @staticmethod
    def store(path, value):
        part = path.with_suffix(".part")
        part.write_text(json.dumps(value, ensure_ascii=False, indent=1), encoding="utf-8")
        part.replace(path)

    def path(self, video):
        return self.videos / f"{hashlib.sha256(video.encode()).hexdigest()[:12]}.json"

    def saved(self, video):
        return self.load(self.path(video), None)

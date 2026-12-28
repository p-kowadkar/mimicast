"""Translate aligned dialogue on this Mac. Only installed languages are used."""
import json
import re
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

_lock = threading.Lock()
_slots = threading.BoundedSemaphore(2)
_build = None


class TranslationError(RuntimeError):
    pass


def base(language):
    if not isinstance(language, str) or not re.fullmatch(r"[a-zA-Z]{2,3}([_-][a-zA-Z0-9]{2,8})*", language):
        raise TranslationError("Choose a supported language code.")
    return re.split("[-_]", language.lower())[0]


def executable():
    global _build
    with _lock:
        if _build is None:
            if sys.platform != "darwin":
                raise TranslationError("On-device translation needs macOS 26 or later.")
            build = tempfile.TemporaryDirectory(prefix="mimicast-language-")
            try:
                subprocess.run(["/usr/bin/swiftc", str(Path(__file__).with_name("translate.swift")),
                                "-o", str(Path(build.name) / "translate")],
                               capture_output=True, check=True, timeout=60)
            except (OSError, subprocess.SubprocessError):
                build.cleanup()
                raise TranslationError("Local translation needs the Mac developer tools and a macOS 26 SDK.") from None
            _build = build
        return str(Path(_build.name) / "translate")


def _batch(texts, source, target):
    body = json.dumps(dict(texts=texts, source=source, target=target)).encode()
    try:
        with _slots:
            result = subprocess.run([executable()], input=body, capture_output=True, timeout=35)
        if result.returncode:
            code = result.stderr.strip().splitlines()[-1:]
            if code == [b"missing"]:
                raise TranslationError(f"Install offline translation languages {source} and {target} on this Mac.")
            if code == [b"unsupported"]:
                raise TranslationError(f"Translation from {source} to {target} is unavailable on this Mac.")
            raise TranslationError("Local translation could not finish this scene.")
        output = json.loads(result.stdout)
    except (OSError, subprocess.SubprocessError, ValueError):
        raise TranslationError("Local translation did not return a usable result.") from None
    if (not isinstance(output, list) or len(output) != len(texts)
            or any(not isinstance(s, str) or not s.strip() or len(s) > 1000 for s in output)):
        raise TranslationError("Local translation lost a line or produced oversized dialogue.")
    return [s.strip() for s in output]


def translate(texts, source, target):
    """Preserve order, repetitions and empty sound cues. Never persist source dialogue."""
    source, target = base(source), base(target)
    if not isinstance(texts, list) or any(not isinstance(s, str) or len(s) > 1000 for s in texts):
        raise TranslationError("Expected dialogue lines of at most 1000 characters.")
    if source == target:
        return texts.copy()
    unique = list(dict.fromkeys(s for s in texts if s.strip()))
    translated = {}
    for pos in range(0, len(unique), 32):
        group = unique[pos:pos + 32]
        translated.update(zip(group, _batch(group, source, target)))
    return [translated.get(s, s) for s in texts]

"""Finds the helper and the audio benchmark. The studio imports both and copies neither."""
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
HELPER = Path(os.environ.get("MIMICAST_HELPER", ROOT / "helper")).resolve()
BENCHMARKS = Path(os.environ.get("MIMICAST_BENCHMARKS", ROOT / "benchmarks")).resolve()
MODELS = BENCHMARKS / ".local" / "models"

for folder in (HELPER, BENCHMARKS):
    if str(folder) not in sys.path:
        sys.path.append(str(folder))


class Problem(Exception):
    """Something the viewer should read. The status is the HTTP code for the page."""

    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


class Stale(Problem):
    """The answer belongs to a place the viewer has already left."""

    def __init__(self):
        super().__init__(410, "That part of the video is no longer needed.")

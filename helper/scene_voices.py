"""Session-local speaker evidence for the optional buffered player. No recordings on disk."""
from collections import OrderedDict
from math import isfinite
from pathlib import Path


class SceneVoices:
    """One instance per watch. Window speaker numbers are never global identities."""

    def __init__(self, model_dir, *, feature=None):
        self.model_dir = Path(model_dir)
        self.feature = feature or self._embedding
        self._model = None
        self.reset()

    def reset(self):
        self.groups = {}
        self.decisions = OrderedDict()
        self.serial = 0

    def _remember(self, key, who):
        self.decisions[key] = who
        if len(self.decisions) > 512:
            self.decisions.popitem(last=False)

    def _embedding(self, samples):
        import numpy as np
        import sherpa_onnx as sh
        from scipy.signal import resample_poly

        if self._model is None:
            import onnxruntime as ort
            options = ort.SessionOptions()
            options.intra_op_num_threads = 2
            # Reuse the prepared character model. Verify this is still current at openrouter.ai/models or the provider's docs.
            self._character = ort.InferenceSession(str(self.model_dir / "anime.onnx"), options,
                                                   providers=["CPUExecutionProvider"])
            # Reuse the prepared benchmark embedding. Verify this is still current at openrouter.ai/models or the provider's docs.
            cfg = sh.SpeakerEmbeddingExtractorConfig(model=str(self.model_dir / "speaker.onnx"), num_threads=2)
            self._model = sh.SpeakerEmbeddingExtractor(cfg)
        stream = self._model.create_stream()
        mono = resample_poly(samples, 160, 441).astype(np.float32)
        stream.accept_waveform(16000, mono)
        stream.input_finished()
        if not self._model.is_ready(stream):
            return None
        actor = np.asarray(self._model.compute(stream))
        character = self._character.run(None, {"waveform": mono[None]})[0][0]
        if not np.linalg.norm(actor) or not np.linalg.norm(character):
            return None
        # Character delivery varies within a scene. Give the character representation more weight.
        return np.concatenate([np.sqrt(.7) * character / np.linalg.norm(character),
                               np.sqrt(.3) * actor / np.linalg.norm(actor)])

    def _match(self, vector):
        import numpy as np

        scores = []
        for name, history in self.groups.items():
            center = np.mean(list(history.values()), axis=0)
            similarity = float(center @ vector / max(1e-8, np.linalg.norm(center)))
            scores.append((similarity, name))
        scores.sort(reverse=True)
        # Leave borderline matches unresolved. A named match needs stronger evidence.
        if scores and scores[0][0] >= .44:
            top, name = scores[0]
            if top < (.52 if name.startswith("voice-") else .65):
                return None
            if len(scores) > 1 and top - scores[1][0] < .08:
                return None
            return name
        if len(scores) >= 32:
            return None
        self.serial += 1
        return f"voice-{self.serial}"

    def annotate(self, pcm, turns, start=0.0):
        """Turn times are relative to this 44.1 kHz mono window. Keep the caller's order."""
        import numpy as np

        audio = np.asarray(pcm, dtype=np.float32)
        if audio.ndim != 1 or not np.isfinite(audio).all() or not isfinite(start) or start < 0:
            raise ValueError("Expected finite mono samples and a nonnegative offset")
        result = [dict(t) for t in turns]
        ordered = sorted(result, key=lambda t: t["start"])
        for t in ordered:
            if not 0 <= t["start"] < t["end"] <= len(audio) / 44100 + .002:
                raise ValueError("Turn outside the audio window")
        previous_end = 0
        for i, turn in enumerate(ordered):
            a, b = turn["start"], turn["end"]
            overlap = a < previous_end or (i + 1 < len(ordered) and ordered[i + 1]["start"] < b)
            previous_end = max(previous_end, b)
            key = (round((start + a) * 1000), round((start + b) * 1000))
            explicit = turn.get("who")
            who = str(explicit) if explicit not in (None, "", 0, "0") else None
            turn.setdefault("mood", "neutral")
            turn["who"] = who
            unchanged = key in self.decisions and self.decisions[key] == who
            if who or turn.get("fixed"):
                prior = self.decisions.get(key)
                if prior != who and prior in self.groups:
                    self.groups[prior].pop(key, None)
                    if not self.groups[prior]:
                        del self.groups[prior]
                self._remember(key, who)
            if overlap or (turn.get("fixed") and who is None) or (unchanged and who):
                continue
            if key in self.decisions and who is None:
                turn["who"] = self.decisions[key]
                continue
            if b - a < .35 or turn.get("event") in ("music", "noise", "silence", "applause", "laughter"):
                continue
            segment = audio[round(a * 44100):round(b * 44100)]
            if np.max(np.abs(segment)) < 1e-5:
                continue
            raw = self.feature(segment)
            if raw is None:
                continue
            vector = np.asarray(raw, dtype=np.float32)
            norm = np.linalg.norm(vector)
            if vector.ndim != 1 or not isfinite(norm) or norm < 1e-8:
                continue
            vector = vector / norm
            chosen = who or self._match(vector)
            turn["who"] = chosen
            # Never let a guessed assignment teach a named voice. Repeated windows count once.
            if chosen and (who or chosen.startswith("voice-")):
                if chosen in self.groups or len(self.groups) < 32:
                    history = self.groups.setdefault(chosen, OrderedDict())
                    history[key] = vector
                    if len(history) > 5:
                        history.popitem(last=False)
            self._remember(key, chosen)
        from delivery import direct
        return direct(result)

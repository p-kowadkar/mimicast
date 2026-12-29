"""Session-local speaker evidence for the optional buffered player. No recordings on disk."""
from collections import OrderedDict
from math import isfinite, log2
from statistics import median
from pathlib import Path

from delivery import SceneLevels


def register(mono):
    """Median fundamental frequency of periodic frames in 16 kHz speech, if sufficiently voiced."""
    import numpy as np

    if len(mono) < 800:
        return None
    # 50 ms frames every 20 ms. Cap work on very long captions.
    frames = np.lib.stride_tricks.sliding_window_view(mono, 800)[::320][:200]
    frames = frames - frames.mean(axis=1, keepdims=True)
    spectrum = np.fft.rfft(frames, 1600)
    corr = np.fft.irfft(abs(spectrum) ** 2)[:, :251]
    energy = np.pad(np.cumsum(frames ** 2, axis=1), ((0, 0), (1, 0)))
    # Normalize by the energy of the overlapping samples at each lag.
    denominator = energy[:, 800:549:-1] + energy[:, 800, None] - energy[:, :251]
    corr = 2 * corr / np.maximum(1e-7, denominator)
    peaks = (corr[:, 1:-1] > corr[:, 2:]) & (corr[:, 1:-1] >= corr[:, :-2])
    scores = corr[:, 1:-1] * peaks
    scores[:, :38] = 0  # roughly 64 to 410 Hz
    threshold = np.maximum(.48, scores.max(axis=1) * .9)
    good = (scores >= threshold[:, None]) & (energy[:, 800, None] > .02 * energy[:, 800].max())
    voiced = good.any(axis=1)
    if voiced.sum() < 12:
        return None
    periods = 1 + good[voiced].argmax(axis=1)
    return float(np.median(16000 / periods))


# A short line says less about its voice. The same person's lines agree by about .74 when both last over a
# second and a half, and by about .49 when one lasts half a second. Strangers agree by .1 to .2 either way.
# More grace than this keeps people together a little better and gives many more of them somebody else's voice.
BRIEF, PLENTY, GRACE = .5, 1.2, .1


def grace(seconds):
    return GRACE * min(1, max(0, (PLENTY - seconds) / (PLENTY - BRIEF)))


def heard_before(times, key):
    """The remembered (start, end) for the same speech, in ms. Listening again after a jump moves the edges a little."""
    if key in times:
        return key
    start, end = key
    best, most = None, 0
    for a, b in times:
        shared = min(b, end) - max(a, start)
        fit = alike((a, b), key)
        if fit > most and (shared >= .6 * (end - start) or abs(a - start) <= 150 and shared >= .5 * min(b - a, end - start)):
            best, most = (a, b), fit
    return best


def alike(one, two):
    """How much of the time two lines cover together is in both, from 0 to 1."""
    shared = min(one[1], two[1]) - max(one[0], two[0])
    return max(0, shared) / (max(one[1], two[1]) - min(one[0], two[0]))


class SceneVoices:
    """One instance per watch. Window speaker numbers are never global identities."""

    def __init__(self, model_dir, *, feature=None):
        self.model_dir = Path(model_dir)
        self.feature = feature
        self._model = None
        self.reset()

    def reset(self):
        self.groups = {}
        self.decisions = OrderedDict()
        self.fixed = OrderedDict()
        self.levels = SceneLevels()
        self.serial = 0

    def _remember(self, key, who):
        self.decisions[key] = who
        if len(self.decisions) > 512:
            self.decisions.popitem(last=False)

    def _unteach(self, key):
        """A line no longer counts towards whoever it was given to."""
        prior = self.decisions.pop(key, None)
        if prior in self.groups:
            self.groups[prior].pop(key, None)
            if not self.groups[prior]:
                del self.groups[prior]

    def _embedding(self, samples):
        import numpy as np
        import sherpa_onnx as sh
        from scipy.signal import resample_poly

        if self._model is None:
            import onnxruntime as ort
            ort.disable_telemetry_events()  # nothing about a watch leaves this computer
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
        vector = np.concatenate([np.sqrt(.7) * character / np.linalg.norm(character),
                                 np.sqrt(.3) * actor / np.linalg.norm(actor)])
        return vector, register(mono)

    def pitch(self, who):
        """How high somebody usually speaks, in Hz, or None."""
        known = [hz for _, hz, _ in self.groups.get(who, {}).values() if hz]
        return median(known) if known else None

    def _match(self, vector, pitch, seconds=PLENTY):
        import numpy as np

        scores = []
        for name, history in self.groups.items():
            center = np.sum([v * min(length, PLENTY) for v, _, length in history.values()], axis=0)
            longest = max(length for *_, length in history.values())
            similarity = float(center @ vector / max(1e-8, np.linalg.norm(center))) + grace(min(seconds, longest))
            pitches = [hz for _, hz, _ in history.values() if hz is not None]
            if pitch and pitches:
                # A register change can weaken a match, never create one on its own.
                distance = abs(12 * log2(pitch / median(pitches)))
                penalty = .10 * max(0, distance - 2)
                if len(pitches) >= 2 and name.startswith("voice-"):
                    # Similar voices can have distinct, steady registers. Allow more
                    # variation for someone whose earlier lines already varied.
                    span = 12 * log2(max(pitches) / min(pitches))
                    tolerance = max(1.0, 2.5 * span)
                    penalty = max(penalty, .25 * (distance - tolerance))
                similarity -= min(.35, penalty)
            scores.append((similarity, name, bool(pitch and pitches)))
        scores.sort(reverse=True)
        # Leave borderline matches unresolved. A named match needs stronger evidence.
        if scores and scores[0][0] >= (.50 if scores[0][2] else .44):
            top, name, _ = scores[0]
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
            if turn.get("fixed"):
                # The same line heard before with slightly different edges. The newest edit is the one that counts.
                for old in [k for k in self.fixed if k != key and alike(k, key) >= .6]:
                    del self.fixed[old]
                for old in [k for k in self.decisions if k != key and alike(k, key) >= .6]:
                    self._unteach(old)
                self.fixed[key] = who
                self.fixed.move_to_end(key)
                if len(self.fixed) > 512:
                    self.fixed.popitem(last=False)
            elif not overlap and (known := heard_before(self.fixed, key)):
                # Re-reading a labelled caption must not silently undo the viewer's edit.
                turn["who"] = self.fixed[known]
                continue
            if overlap:
                continue
            unchanged = key in self.decisions and self.decisions[key] == who
            if who or turn.get("fixed"):
                if self.decisions.get(key) != who:
                    self._unteach(key)
                self._remember(key, who)
            if (turn.get("fixed") and who is None) or (unchanged and who):
                continue
            if who is None and (known := heard_before(self.decisions, key)) and (known == key or self.decisions[known]):
                turn["who"] = self.decisions[known]
                continue
            if b - a < .35 or turn.get("event") in ("music", "noise", "silence", "applause", "laughter"):
                continue
            segment = audio[round(a * 44100):round(b * 44100)]
            if np.max(np.abs(segment)) < 1e-5:
                continue
            sample = (self.feature(segment), None) if self.feature else self._embedding(segment)
            if sample is None or sample[0] is None:
                continue
            raw, pitch = sample
            vector = np.asarray(raw, dtype=np.float32)
            norm = np.linalg.norm(vector)
            if vector.ndim != 1 or not isfinite(norm) or norm < 1e-8:
                continue
            vector = vector / norm
            chosen = who or self._match(vector, pitch, b - a)
            turn["who"] = chosen
            # Never let a guessed assignment teach a named voice. Repeated windows count once.
            if chosen and (who or chosen.startswith("voice-")):
                if chosen in self.groups or len(self.groups) < 32:
                    history = self.groups.setdefault(chosen, OrderedDict())
                    history[key] = (vector, pitch, b - a)
                    if len(history) > 5:
                        history.popitem(last=False)
            self._remember(key, chosen)
        return self.levels.direct(result, start)

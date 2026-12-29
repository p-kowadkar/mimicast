"""Local inference on waveforms. No saved clips, subtitles or assigned cast required."""
import os
import sys
from time import perf_counter

import numpy as np
from scipy.cluster.hierarchy import fcluster, linkage
from scipy.signal import resample_poly

from prepare import MODELS

RATE = 44100
WINDOW = 6 * RATE


def memory():
    import resource
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return round(rss / (1024 ** 2 if sys.platform == "darwin" else 1024), 1)


def mono16(samples):
    return resample_poly(samples, 160, 441).astype("float32")


class Separator:
    def __init__(self, device="auto"):
        os.environ["HF_HUB_OFFLINE"] = "1"
        import torch
        from dbs.models import DBSTIGER
        torch.set_num_threads(4)
        self.device = ("mps" if torch.backends.mps.is_available() else "cpu") if device == "auto" else device
        self.net = DBSTIGER.from_pretrained(str(MODELS / "tiger")).eval().to(self.device)
        # The upstream string-based Tensor.type() cannot resolve torch.mps.FloatTensor.
        self.net._window = lambda audio: torch.hann_window(self.net.win).to(audio)

    def __call__(self, samples):
        import torch
        if len(samples) != WINDOW:
            raise ValueError("Expected one six-second block")
        with torch.inference_mode():
            x = torch.from_numpy(samples.copy()).to(self.device).view(1, 1, -1)
            music, effects, speech = self.net(x)[0].cpu().numpy()
        stems = np.stack([speech, music + effects])
        if not np.isfinite(stems).all():
            raise ValueError("Non-finite output from separator")
        return stems


def engine_config():
    import sherpa_onnx as sh
    seg = sh.OfflineSpeakerSegmentationPyannoteModelConfig(model=str(MODELS / "segmentation.onnx"))
    return sh.OfflineSpeakerDiarizationConfig(
        segmentation=sh.OfflineSpeakerSegmentationModelConfig(pyannote=seg, num_threads=2),
        embedding=sh.SpeakerEmbeddingExtractorConfig(model=str(MODELS / "speaker.onnx"), num_threads=2),
        clustering=sh.FastClusteringConfig(threshold=.5),
        min_duration_on=.15, min_duration_off=.2)


def tag(text):
    name = text.strip("<|>").lower()
    return "unknown" if name in ("", "emo_unknown", "event_unk") else name


def cluster(embeddings):
    """Exploratory cut at 0.45 cosine similarity. Only group within the current recording."""
    if len(embeddings) < 2:
        return list(range(len(embeddings)))
    tree = linkage(np.stack(embeddings), method="average", metric="cosine")
    ids = {}
    return [ids.setdefault(label, len(ids)) for label in fcluster(tree, .55, criterion="distance")]


class Listener:
    def __init__(self):
        import onnxruntime as ort
        ort.disable_telemetry_events()
        import sherpa_onnx as sh
        self.diarizer = sh.OfflineSpeakerDiarization(engine_config())
        self.rec = sh.OfflineRecognizer.from_sense_voice(
            str(MODELS / "sense.onnx"), str(MODELS / "tokens.txt"), num_threads=3)
        options = ort.SessionOptions()
        options.intra_op_num_threads = 2
        self.characters = ort.InferenceSession(str(MODELS / "anime.onnx"), options,
                                              providers=["CPUExecutionProvider"])

    def identify(self, samples, turns):
        # A mono mixture cannot supply independent embeddings for simultaneous speakers.
        selected, vectors = [], []
        for turn in turns:
            turn["character"] = None
            start, end = turn["start"], turn["end"]
            if end - start < .35 or any(other is not turn and other["start"] < end and
                                        other["end"] > start for other in turns):
                continue
            span = samples[round(start * 16000):round(end * 16000)]
            vec = self.characters.run(None, {"waveform": span[None]})[0][0]
            if np.isfinite(vec).all() and np.linalg.norm(vec) > 0:
                selected.append(turn)
                vectors.append(vec)
        for turn, label in zip(selected, cluster(vectors)):
            turn["character"] = label

    def emotion(self, samples):
        if len(samples) < 2400 or np.max(np.abs(samples)) < 1e-5:
            return {"emotion": "unknown", "event": "unknown", "language": "unknown"}
        s = self.rec.create_stream()
        s.accept_waveform(16000, samples)
        self.rec.decode_stream(s)
        result = s.result
        return {"emotion": tag(result.emotion), "event": tag(result.event), "language": tag(result.lang)}

    def analyze(self, audio):
        start = perf_counter()
        samples = mono16(audio)
        segments = []
        if len(samples) >= 2400 and np.max(np.abs(samples)) >= 1e-5:
            segments = self.diarizer.process(samples).sort_by_start_time()
        split = perf_counter()
        turns = []
        for seg in segments:
            # A long monologue may have more than one emotional beat.
            lo, end = round(seg.start * 16000), min(len(samples), round(seg.end * 16000))
            while lo < end:
                hi = min(end, lo + 12 * 16000)
                segment = samples[lo:hi]
                level = 10 * np.log10(max(1e-12, float(np.mean(segment ** 2))))
                turns.append({"start": round(lo / 16000, 3), "end": round(hi / 16000, 3),
                              "speaker": int(seg.speaker), "dbfs": round(level, 1), **self.emotion(segment)})
                lo = hi
        tagged = perf_counter()
        self.identify(samples, turns)
        return {"turns": turns, "speakers": len({t["speaker"] for t in turns}),
                "characters": len({t["character"] for t in turns if t["character"] is not None}),
                "diarize_s": round(split - start, 3), "emotion_s": round(tagged - split, 3),
                "character_s": round(perf_counter() - tagged, 3)}


def voice_for_span(turns, start, end, field="speaker"):
    """Use the most speech overlap, abstaining on ties or silence."""
    covered = {}
    for turn in turns:
        overlap = min(end, turn["end"]) - max(start, turn["start"])
        if overlap > 0 and turn[field] is not None:
            key = turn[field]
            covered[key] = covered.get(key, 0) + overlap
    if not covered:
        return None
    order = sorted(covered, key=covered.get, reverse=True)
    if len(order) > 1 and covered[order[0]] - covered[order[1]] < .01:
        return None
    return f"speaker-{order[0]}"

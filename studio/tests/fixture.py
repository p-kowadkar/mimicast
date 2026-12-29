"""An original scene made on the spot: invented dialogue in installed voices over music, effects and a sync mark.

    python tests/fixture.py <folder> [ja|ko|en]     needs ffmpeg for the video
"""
import io
import json
import subprocess
import sys
import wave
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import shared  # noqa: E402,F401
import numpy as np  # noqa: E402
from scipy.signal import resample_poly  # noqa: E402

from speech import local_speech  # noqa: E402

RATE = 44100
SCRIPTS = {
    "ja": [(0, "駅の鍵をどこに置いたの。"), (1, "赤い箱の中に入れたよ。"), (0, "箱はもう空っぽだった。"),
           (2, "それなら私が昨日持っていったわ。"), (1, "どうして何も言わなかったんだ。"), (2, "驚かせたかったの。ごめんなさい。"),
           (0, "とにかく急ごう。最後の電車が出てしまう。"), (1, "先に行って。すぐに追いつくから。")],
    "ko": [(0, "역 열쇠를 어디에 두었어요?"), (1, "빨간 상자 안에 넣었어요."), (0, "상자는 벌써 비어 있었어요."),
           (2, "그럼 제가 어제 가져갔어요."), (1, "왜 아무 말도 하지 않았어요?"), (2, "놀라게 해 주고 싶었어요. 미안해요."),
           (0, "어쨌든 서두르자. 마지막 기차가 곧 떠나요."), (1, "먼저 가세요. 금방 따라갈게요.")],
    "en": [(0, "Where did you put the station key?"), (1, "I left it inside the red box."), (0, "The box was already empty."),
           (2, "Then I must have taken it yesterday."), (1, "Why didn't you say anything?"), (2, "I wanted to surprise you. I'm sorry."),
           (0, "Anyway, hurry. The last train is about to leave."), (1, "Go ahead. I'll catch up with you soon.")],
}
MEANT = [text for _, text in SCRIPTS["en"]]
VOICES = {"ja": ("kyoko", "reed", "grandma"), "ko": ("yuna", "reed", "grandma"), "en": ("samantha", "daniel", "moira")}


def say(language, name, text):
    system = local_speech().select(language)
    voice = next(v for v in system.voices if name in v)
    with wave.open(io.BytesIO(system.speak(system.request(text, voice)))) as clip:
        sound = np.frombuffer(clip.readframes(clip.getnframes()), "<i2") / 32768
    sound = resample_poly(sound, 147, 80)
    loud = np.flatnonzero(np.abs(sound) > .01)
    return sound[loud[0]:loud[-1]]


def scene(language, gap=.7, first=2.0, script=None):
    """dialogue, background, lines. The three voices differ and one of them leaves and returns."""
    said, meant, cast = script or (SCRIPTS[language], MEANT, VOICES[language])
    parts, at = [], first
    for who, text in said:
        clip = say(language, cast[who], text)
        clip = clip * .11 / np.sqrt(np.mean(clip ** 2))
        parts.append((at, who, text, clip))
        at += len(clip) / RATE + gap
    length = int((at + 3) * RATE)
    dialogue = np.zeros(length)
    lines = []
    for i, (start, who, text, clip) in enumerate(parts):
        a = round(start * RATE)
        dialogue[a:a + len(clip)] += clip
        lines.append({"start": round(start, 3), "end": round(start + len(clip) / RATE, 3), "who": who, "text": text, "meant": meant[i]})
    t = np.arange(length) / RATE
    rng = np.random.default_rng(11)
    music = sum(.022 * np.sin(2 * np.pi * f * t) * (.6 + .4 * np.sin(2 * np.pi * t / p)) for f, p in ((196, 3), (246.9, 5), (293.7, 4), (392, 7)))
    effects = np.zeros(length)
    for k in range(1, int(t[-1] // 4) + 1):  # a thud every four seconds
        a = 4 * k * RATE
        n = min(RATE // 3, length - a)
        effects[a:a + n] += .16 * rng.normal(size=n) * np.exp(-np.arange(n) / 2500)
    for k in range(1, int(t[-1] // 5) + 1):  # the sync mark, heard as the picture flashes
        a = 5 * k * RATE
        n = RATE // 10
        effects[a:a + n] += .3 * np.sin(2 * np.pi * 3000 * t[:n])
    return dialogue.astype("float32"), (music + effects).astype("float32"), lines


def vtt(lines, key="text"):
    def clock(s):
        return f"{int(s // 60):02}:{s % 60:06.3f}"
    return "WEBVTT\n\n" + "\n\n".join(f"{clock(r['start'])} --> {clock(r['end'])}\n{r[key]}" for r in lines) + "\n"


def film(sound, output):
    """White for a tenth of a second every five, a moving bar otherwise, so any slip can be measured."""
    seconds = len(sound) / RATE
    data = (np.clip(sound, -1, 1) * 32767).astype("<i2").tobytes()
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"color=c=0x203040:s=640x360:r=30:d={seconds}",
                    "-f", "s16le", "-ar", str(RATE), "-ac", "1", "-i", "pipe:0",
                    "-vf", "drawbox=x='mod(t*60,600)':y=300:w=40:h=20:color=orange:t=fill,"
                           "drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='gte(t,5)*lt(mod(t,5),0.1)'",
                    "-c:v", "libvpx", "-b:v", "800k", "-g", "30", "-c:a", "libopus", "-b:a", "128k", "-shortest", str(output)],
                   input=data, check=True)


if __name__ == "__main__":
    folder, language = Path(sys.argv[1]), (sys.argv[2:] or ["ja"])[0]
    folder.mkdir(parents=True, exist_ok=True)
    dialogue, background, lines = scene(language)
    film(dialogue + background, folder / "scene.webm")
    (folder / "scene.vtt").write_text(vtt(lines))
    (folder / "scene.json").write_text(json.dumps({"seconds": len(dialogue) / RATE, "lines": lines}, ensure_ascii=False))
    print(f"{len(dialogue) / RATE:.1f} s, {len(lines)} lines")

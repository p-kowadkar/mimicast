"""Run invented lines through the real installed translator, without speech recognition.

    python3 benchmarks/translation.py [--lines] [--source ja] [--target hi]

The English descriptions indicate intended meaning. Review the words in context, not by exact strings.
The first call per process includes compilation. The warm run covers the entire set.
"""
import argparse
import sys
from pathlib import Path
from time import perf_counter

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "helper"))
import languages

SCENES = {
    "ja": [
        ("ロビーで座っていて。", "Ask the listener to stay seated in the lobby."),
        ("兄に事情を説明してきて。", "Ask the listener to go explain the situation to the older brother."),
        ("花を選んできて。", "Ask the listener to go pick out flowers."),
        ("明日は働かなくていいよ。", "There is no need to work tomorrow."),
        ("妹は急がなくていいです。", "My younger sister does not have to hurry."),
        ("いい案を思いついた。", "I had a good idea."),
        ("フェリーがもうすぐ出発する。", "The ferry will depart soon."),
        ("夜行列車は何時に着く？", "Ask when the night train arrives."),
        ("待っていてくれる？", "Ask if the listener will wait."),
        ("あなたが払う必要はない。", "The listener does not need to pay."),
        ("借りた本を返した。", "I returned the book I borrowed."),
        ("あいつが助けてくれた。", "That person helped me."),
        ("今夜は出かけないで。", "Ask the listener not to go out tonight."),
        ("駅まで迎えに行くよ。", "Offer to pick someone up at the station."),
        ("明日の朝、船が到着します。", "The ship will arrive tomorrow morning."),
        ("私はまだ決めていない。", "I have not decided yet."),
    ],
    "ko": [
        ("안 따라가.", "Refuse to follow."),
        ("안 읽어.", "Say I do not read it."),
        ("안 놀아.", "Refuse to play."),
        ("안 돌아와.", "Say someone is not coming back."),
        ("안 빌려.", "Refuse to borrow it."),
        ("안 믿어.", "Say I do not believe it."),
        ("안 들어와?", "Ask whether someone is coming in."),
        ("따라가지 마.", "Tell the listener not to follow."),
        ("이번에는 안 할래.", "Decline to do it this time."),
        ("사진을 찍지 마세요.", "Ask the listener not to take pictures."),
        ("아직 안 끝났어.", "It is not over yet."),
        ("내일까지 끝내야 해요.", "It must be finished by tomorrow."),
        ("저녁을 사 줄게.", "Offer to buy dinner for the listener."),
        ("이 돈은 네가 빌려준 거야.", "The listener lent this money."),
        ("비행기는 곧 도착할 거예요.", "The plane will arrive soon."),
        ("여기서 내리지 않아도 돼요.", "There is no need to get off here."),
    ],
}


def run(source, target, show):
    scene = SCENES[source]
    lines = [text for text, _ in scene]
    start = perf_counter()
    languages.translate(lines[:8], source, target)
    first = perf_counter()
    output = languages.translate(lines, source, target)
    end = perf_counter()
    print(f"{source} to {target}: first 8 {first-start:.2f}s, warm {len(lines)} {end-first:.2f}s", flush=True)
    if show:
        for (text, meaning), result in zip(scene, output):
            print(text, meaning, result, sep=" | ", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", choices=SCENES)
    parser.add_argument("--target", choices=["en", "hi"])
    parser.add_argument("--lines", action="store_true")
    args = parser.parse_args()
    for source in [args.source] if args.source else SCENES:
        for target in [args.target] if args.target else ["en", "hi"]:
            run(source, target, args.lines)

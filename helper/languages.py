"""Translate aligned dialogue on this Mac. Only installed languages are used."""
import json
import re
import subprocess
import sys
import tempfile
import threading
import unicodedata
from pathlib import Path

_lock = threading.Lock()
_slots = threading.BoundedSemaphore(2)
_build = None
# Speech recognition and plain captions often write a question as a statement, and Hindi then says it as one.
# A question word makes it a question, unless it means "some" or "any", or sits inside a longer sentence.
# いつ means "when" on its own, but can also be part of a pronoun or a verb in -itsuku.
_WHEN = r"(?<![あこそど])(?!(?<=[一-龯い])いつ[かきくけこい])いつ"
_ASKS = {
    "ja": (re.compile(rf"(誰|だれ|何|なに|どこ|{_WHEN}|どれ|どっち|どちら|いくつ|いくら)(?!.?[かも]|でも|にも|とか|より|まで)|どうして(?!も)|どう(?=です|だ|なっ|する)|なぜ|なんで(?!も)|(です|ます|でした|ました|ません)か$"),
           re.compile(r"[のだたうかすい]$"), re.compile(r"[かて](?=[、\s]*(わか|分か|知|教|覚|聞|見|気))|(なら|でも|ても|けど|から|ので)")),
    "ko": (re.compile(r"누가|누구(?!나|도|든|라도)|왜(?!냐|곡|소)|어디(?!나|든|선가|에나|에선가|라도)|언제(?!나|든|까지나)|무엇|무슨|뭐(?!든|라도)|뭘|어떻게|얼마나|어때"),
           re.compile(r"[요어아지니냐까나가죠데래해야]$"), re.compile(r"[는은던을]지|몰라|모르|니까|라고|다고|냐고")),
}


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
                                str(Path(__file__).with_name("meaning.swift")),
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


def asked(text, source):
    """The line with a question mark when its last sentence can only be a question."""
    if source not in _ASKS:
        return text
    word, ending, inside = _ASKS[source]
    whole = text.rstrip()
    body = whole.rstrip("。.")
    last = re.split(r"[。．.!?！？…]", body)[-1]
    if not last or not word.search(last) or not ending.search(last) or inside.search(last):
        return text
    return body + ("？" if source == "ja" else "?")


def for_translation(text, source, target):
    """Clarify a standalone turn without adding a subject or borrowing the previous speaker's words."""
    line = asked(text, source)
    if target not in ("en", "hi") or len(line) + len("ください") > 1000:
        return line
    if source == "ja":
        # Lack of obligation, not a prohibition.
        if re.fullmatch(r"[^。．.!?！？…]+(?<!く)なくていい(?:よ|です)?[。.!！]?", line):
            before, _, ending = line.rpartition("なくていい")
            return before + "なくてもいい" + ending
        # A final -te kite or -te ite can otherwise read as a completed action or a fragment.
        request = re.fullmatch(r"([^。．.!?！？…]+[てで][きい]て)([。.!！]?)", line)
        if request and not re.search(r"(私|僕|俺|わたし|ぼく)[がは]", line):
            return request[1] + "ください" + request[2]
    if source == "ko":
        # Short 안 + informal present can be mistaken for a command. Preserve the negation
        # and use the polite ending only for unmarked -a, -eo and -yeo forms.
        reply = re.fullmatch(r"(안 [가-힣]{1,5})([.!！]?)", line)
        if reply and not reply[1].endswith(("다", "나", "자")):
            syllables = unicodedata.normalize("NFD", reply[1])
            if syllables[-1] in "\u1161\u1165\u1167" and "\u11bb" not in syllables:
                return reply[1] + "요" + reply[2]
    return line


def translate(texts, source, target):
    """Preserve order, repetitions and empty sound cues. Never persist source dialogue."""
    source, target = base(source), base(target)
    if not isinstance(texts, list) or any(not isinstance(s, str) or len(s) > 1000 for s in texts):
        raise TranslationError("Expected dialogue lines of at most 1000 characters.")
    if source == target:
        return texts.copy()
    unique = list(dict.fromkeys(s for s in texts if s.strip()))
    translated = {}
    # Japanese and Korean into Hindi are also checked against English, which takes three times as long.
    size = 8 if source in _ASKS and target == "hi" else 32
    for pos in range(0, len(unique), size):
        group = unique[pos:pos + size]
        prepared = [for_translation(s, source, target) for s in group]
        translated.update(zip(group, _batch(prepared, source, target)))
    return [translated.get(s, s) for s in texts]

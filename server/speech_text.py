"""Keep local English narration usable on pages with mixed writing systems."""
from functools import lru_cache
import re
import unicodedata

from misaki.espeak import EspeakG2P
from misaki.token import MToken

# The English fallback sometimes spells out the Unicode code of every character.
# Ask the bundled phonemizer for an approximate pronunciation in these scripts.
# These hints cannot identify the language from its writing system alone.
SCRIPTS = {
    'ARABIC': 'ar', 'CYRILLIC': 'ru', 'CJK': 'cmn', 'GREEK': 'el',
    'HEBREW': 'he', 'DEVANAGARI': 'hi', 'HIRAGANA': 'ja',
    'KATAKANA': 'ja', 'HANGUL': 'ko',
}


def pronunciation_hint(word):
    if word.isascii():
        return None
    hint = None
    for char in word:
        if char.isascii() or not char.isalpha():
            continue
        script = unicodedata.name(char, '').split(' ', 1)[0]
        if script in ('HIRAGANA', 'KATAKANA'):
            return 'ja'
        hint = hint or SCRIPTS.get(script)
    return hint


@lru_cache(maxsize=len(SCRIPTS))
def phonemizer(language):
    return EspeakG2P(language=language)


def speech_tokens(text, pipeline, vocab):
    """Use the standard English pipeline for contiguous English text.

    Keep each source spelling on the token, so generated timestamps refer to
    the original words even when one unspaced passage has several tokens.
    """
    tokens = []
    start = 0
    for match in re.finditer(r'\S+', text):
        word = match.group()
        language = pronunciation_hint(word)
        if not language:
            continue
        if text[start:match.start()].strip():
            english = pipeline.g2p(text[start:match.start()].strip())[1]
            if english:
                english[-1].whitespace = ' '
                tokens.extend(english)
        # Avoid the model's 510-phoneme truncation for unspaced scripts.
        for i in range(0, len(word), 40):
            section = word[i:i+40]
            sounds = phonemizer(language)(section)[0]
            sounds = ''.join(c for c in sounds if c in vocab).strip()
            separate = i + 40 >= len(word) and match.end() < len(text)
            tokens.append(MToken(section, 'X', ' ' if separate else '', phonemes=sounds))
        start = match.end()
    if text[start:].strip():
        tokens.extend(pipeline.g2p(text[start:].strip())[1])
    return tokens

"""Read one agent JSON answer without losing conflicting fields."""

import json
import math
import re


def read_answer(text: str) -> dict:
    def unique(pairs):
        obj = dict(pairs)
        if len(obj) != len(pairs):
            raise ValueError("duplicate field in agent answer")
        return obj

    text = text.removeprefix("\ufeff").strip()
    wrapper = re.fullmatch(r"(`{3,}|~{3,})[ \t]*(?:json|text|md|markdown)?[ \t]*\r?\n(.*)\r?\n[ \t]*(`+|~+)", text, re.I | re.S)
    if wrapper and wrapper[3].startswith(wrapper[1]):
        text = wrapper[2]
    def invalid_number(token):
        raise ValueError(f"invalid number in agent answer: {token}")

    def finite_float(token):
        value = float(token)
        if not math.isfinite(value) or (value == 0 and re.search("[1-9]", token.lower().split("e")[0])):
            invalid_number(token)
        return value

    answer = json.loads(text, object_pairs_hook=unique, parse_constant=invalid_number, parse_float=finite_float)
    if not isinstance(answer, dict):
        raise ValueError("expected one JSON object")
    return answer

"""Versioned CSV for editing titles in a persisted run."""
import csv
import io
import re
from collections import Counter

MAX_BYTES = 256_000
MAX_ROWS = 1000
HEADER = ["Case ID", "Version", "Title"]
MARKER = "ai-qa-saved-run-titles-v1"


def _plain_text(title: str) -> str:
    # Prevent exported titles from becoming spreadsheet formulas. Escape a
    # literal initial apostrophe too so the codec is reversible.
    if title.startswith("'") or title.lstrip().startswith(("=", "+", "-", "@", "＝", "＋", "－", "＠")):
        return "'" + title
    return title


def render(scope: str, rows: list[dict]) -> str:
    result = io.StringIO(newline="")
    writer = csv.writer(result)
    writer.writerow([MARKER, scope, ""])
    writer.writerow(HEADER)
    writer.writerows(
        (row["db_id"], row["version"], _plain_text(row["title"])) for row in rows
    )
    value = result.getvalue()
    if len(rows) > MAX_ROWS or len(value.encode("utf-8")) > MAX_BYTES:
        raise ValueError("This run exceeds the editable CSV limit.")
    return value


def parse(scope: str, raw: bytes) -> tuple[list[tuple[int, int, int, str]], dict[int, str]]:
    """Validate framing before any writes; report bad rows by physical line."""
    try:
        source = raw.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise ValueError("Choose a UTF-8 CSV file.") from exc

    reader = csv.reader(io.StringIO(source, newline=""), strict=True)
    candidates: list[tuple[int, int, int, str]] = []
    outcomes: dict[int, str] = {}
    counts: Counter[int] = Counter()
    line = 1
    try:
        if next(reader, None) != [MARKER, scope, ""] or next(reader, None) != HEADER:
            raise ValueError("Choose an editable CSV exported from this saved run.")
        for index in range(MAX_ROWS + 1):
            line = reader.line_num + 1
            row = next(reader, None)
            if row is None:
                break
            if index == MAX_ROWS:
                raise ValueError("This CSV exceeds the row limit.")
            case_id = int(row[0]) if row and re.fullmatch(r"[1-9][0-9]{0,17}", row[0]) else None
            if case_id is not None:
                counts[case_id] += 1
            if (case_id is None or len(row) != 3
                    or not re.fullmatch(r"[1-9][0-9]{0,17}", row[1])):
                outcomes[line] = "invalid"
                continue
            title = row[2]
            if title.startswith("'") and _plain_text(title[1:]) == title:
                title = title[1:]
            if not (2 <= len(title) <= 300) or not title.strip() or "\x00" in title:
                outcomes[line] = "invalid"
                continue
            candidates.append((line, case_id, int(row[1]), title))
    except csv.Error as exc:
        raise ValueError(f"Malformed CSV near line {line}.") from exc

    unique = []
    for line, case_id, version, title in candidates:
        if counts[case_id] > 1:
            outcomes[line] = "duplicate"
        else:
            unique.append((line, case_id, version, title))
    return unique, outcomes

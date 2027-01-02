#!/usr/bin/env python3
"""Idempotently merge Taskmaster and Pocket ID blocks into cuteboi's Caddyfile.

- Taskmaster block (indented, marked '# BEGIN TASKMASTER WEB' .. '# END TASKMASTER WEB')
  is inserted inside the main eating-shits.dynv6.net site right before the Memos
  fallback handle, or replaced in place when markers already exist.
- Pocket ID site block (top-level, marked '# BEGIN POCKETID SITE' .. '# END POCKETID SITE')
  is appended at the end of the Caddyfile or replaced in place when markers exist.
- Pure text transform: never touches the file unless all marker/anchor checks succeed.
"""

from __future__ import annotations

import re
import sys


def _find_line_bounds(text: str, start_marker: str, end_marker: str) -> tuple[int, int] | None:
    sm = re.search(rf"^[ \t]*{re.escape(start_marker)}[ \t]*$", text, re.MULTILINE)
    em = re.search(rf"^[ \t]*{re.escape(end_marker)}[ \t]*$", text, re.MULTILINE)
    if (sm is None) != (em is None):
        raise ValueError(f"Incomplete marker pair for {start_marker!r}; refusing to modify Caddyfile")
    if sm is None or em is None:
        return None
    if em.start() < sm.start():
        raise ValueError(f"End marker precedes start marker for {start_marker!r}")
    line_start = text.rfind("\n", 0, sm.start()) + 1
    newline_after_end = text.find("\n", em.end())
    line_end = len(text) if newline_after_end == -1 else newline_after_end
    return line_start, line_end


def _join_blocks(*parts: str) -> str:
    non_empty = [p.strip("\n") for p in parts if p.strip("\n")]
    return "\n\n".join(non_empty) + "\n"


def _upsert_marked(text: str, start_marker: str, end_marker: str, block: str, anchor: str | None) -> str:
    bounds = _find_line_bounds(text, start_marker, end_marker)
    clean_block = block.strip("\n")
    if bounds is not None:
        s, e = bounds
        return _join_blocks(text[:s], clean_block, text[e:])
    if anchor is not None:
        if anchor not in text:
            raise ValueError("Anchor block not found in Caddyfile; refusing to modify Caddyfile")
        idx = text.index(anchor)
        return _join_blocks(text[:idx], clean_block, text[idx:])
    return _join_blocks(text, clean_block)


def update_caddyfile(
    text: str,
    taskmaster_block: str,
    pocketid_block: str,
    taskmaster_anchor: str = "  handle {\n    reverse_proxy 127.0.0.1:5230\n  }",
) -> str:
    """Return updated Caddyfile content (LF line endings), preserving Memos and /auth/admin."""
    normalized = text.replace("\r\n", "\n").lstrip("\ufeff")
    out = _upsert_marked(
        normalized,
        "# BEGIN TASKMASTER WEB",
        "# END TASKMASTER WEB",
        taskmaster_block,
        taskmaster_anchor,
    )
    if pocketid_block.strip():
        out = _upsert_marked(out, "# BEGIN POCKETID SITE", "# END POCKETID SITE", pocketid_block, None)
    return out


def main(argv: list[str]) -> int:
    if len(argv) != 4:
        print("Usage: update-caddyfile.py <Caddyfile> <taskmaster-block-file> <pocketid-block-file>", file=sys.stderr)
        return 2
    caddy_path, tm_path, pid_path = argv[1], argv[2], argv[3]
    with open(caddy_path, encoding="utf-8") as f:
        original = f.read()
    with open(tm_path, encoding="utf-8") as f:
        tm_block = f.read()
    with open(pid_path, encoding="utf-8") as f:
        pid_block = f.read()
    updated = update_caddyfile(original, tm_block, pid_block)
    with open(caddy_path, "w", encoding="utf-8", newline="\n") as f:
        f.write(updated)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

"""Fail on lines longer than 100 characters that the formatters leave alone.

A line may run past the limit only when it can't be broken: a Markdown table row,
or a line with a URL and no space after column 100.
"""

import sys

LIMIT = 100


def allowed(path, line):
    if path.endswith(".md") and line.lstrip().startswith("|"):
        return True
    return "://" in line and " " not in line[LIMIT:]


failed = False
for path in sys.argv[1:]:
    with open(path, encoding="utf-8") as file:
        for number, line in enumerate(file, 1):
            line = line.rstrip("\n")
            if len(line) > LIMIT and not allowed(path, line):
                print(f"{path}:{number}: {len(line)} characters", file=sys.stderr)
                failed = True

sys.exit(1 if failed else 0)

#!/usr/bin/env python3
"""Run one genealogy method, and print only what it saved.

    run.py <type> <method> <name> ['<json arguments>']
    run.py claim packet mary-mother-of-ann
    run.py question add_lead parents-of-ann '{"id":"will","what":"..."}'

It finds the repository above the current folder and uses its server, if
.swamp.yaml names one. When the server turns people away because it is busy or
starting, it waits and tries again.
"""

import json
import re
import subprocess
import sys
import time
from pathlib import Path

WAITS = [5, 10, 20, 30, 30]
# The server refuses these before it runs anything, so trying again is safe.
BUSY = re.compile(
    r"\b429\b|too many (?:requests|connections)|sign in to the host again"
    r"|HTTP 50[23]\) while connecting",
    re.I,
)


def documents(text):
    """Swamp may print notices around its answer. Return every JSON object."""
    found, decoder, at = [], json.JSONDecoder(), 0
    while (at := text.find("{", at)) >= 0:
        try:
            value, at = decoder.raw_decode(text, at)
            found.append(value)
        except json.JSONDecodeError:
            at += 1
    return found


def main():
    if len(sys.argv) not in (4, 5):
        sys.exit(__doc__)
    kind, method, name = sys.argv[1:4]
    given = sys.argv[4] if len(sys.argv) == 5 else "{}"
    try:
        json.loads(given)
    except json.JSONDecodeError as error:
        sys.exit(f"The arguments are not valid JSON: {error}")

    here = Path.cwd()
    repo = next((p for p in [here, *here.parents] if (p / ".swamp.yaml").exists()), None)
    if not repo:
        sys.exit("There is no Swamp repository here. Run this from inside one.")
    server = re.search(
        r"^serverAddress:\s*['\"]?([^'\"\s]+)", (repo / ".swamp.yaml").read_text(), re.M
    )
    command = [
        "swamp", "behavior", "run", f"@josh/genealogy/{kind}", method, name,
        "--input", given, "--literal-inputs", "--skip-reports", "--json",
        *(["--server", server[1]] if server else []),
    ]
    for wait in [*WAITS, None]:
        done = subprocess.run(command, cwd=repo, capture_output=True, text=True)
        said = done.stdout + done.stderr
        if done.returncode == 0 or wait is None or not BUSY.search(said):
            break
        time.sleep(wait)

    answers = documents(done.stdout) + documents(done.stderr)
    if done.returncode != 0:
        error = next((a["error"] for a in answers if a.get("error")), said.strip())
        sys.exit(error if isinstance(error, str) else json.dumps(error, indent=1))
    saved = next((a["dataArtifacts"] for a in answers if "dataArtifacts" in a), [])
    print(json.dumps(
        [{"saved": s["name"], **(s.get("attributes") or {})} for s in saved],
        indent=1, ensure_ascii=False,
    ))


main()

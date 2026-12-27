# Genealogy

Genealogy with proof for [Swamp](https://github.com/swamp-club/swamp). Agents draft people, records, and claims; a claim enters the tree only when its evidence passes the Genealogical Proof Standard rules and either independent judges from different model providers all find it proven or the family signs it off. Family stories are kept beside evidence and never count as proof.

One Swamp repository holds the entire family graph, and the tree can be explored from any person. The bundled **Family Tree** app shows the tree, the evidence and readings behind every link, all stored scans and recordings, and lets the family approve claims or send them back.

## Installation

Install the extension in your Swamp repository:

```sh
swamp extension pull @josh/genealogy
```

The extension requires Swamp `20261227.115938.0` or newer (for the behavior spelling and app platform `1.15` with `downloads:write`).

Enable the bundled Family Tree app once installed:

```sh
swamp app approve @josh/family-tree
```

## Quick Start

Create the core singleton behaviors (`desk`, `tree`, `sign-off`, `queue`, `index`, `chronicle`, `bulk`) and draft your first person, record, and claim:

```sh
swamp behavior create @josh/genealogy/desk desk
swamp behavior create @josh/genealogy/tree tree \
  --global-arg proband=ann-example
swamp behavior create @josh/genealogy/sign-off sign-off

swamp behavior run @josh/genealogy/person draft ann-example \
  --input '{"name":"Ann Example","living":false,"visibility":"shareable"}'
swamp behavior run @josh/genealogy/record cite will-1820 \
  --input '{"title":"Will of Abel Example","form":"image","repository":"Example County Probate Court","locator":"Book B, p. 42"}'
swamp behavior run @josh/genealogy/claim propose abel-father-of-ann \
  --input '{"statement":{"kind":"father","subject":"ann-example","object":"abel-example"},"by":"researcher","reason":"Named in 1820 will"}'
```

Refresh the tree and inspect any behavior's methods and argument schemas:

```sh
swamp behavior run tree refresh
swamp behavior type describe @josh/genealogy/claim --json
```

If you store an optional U.S. National Archives Catalog API key, keep it in a Swamp vault and reference it with a vault expression rather than placing it inline:

```sh
swamp vault put genealogy-secrets NARA_API_KEY
swamp behavior create @josh/genealogy/national-archives national-archives \
  --global-arg 'catalogKey=${{ vault.get("genealogy-secrets", "NARA_API_KEY") }}'
```

## Behaviors

### Core research & proof

| Behavior type | Purpose |
| --- | --- |
| `@josh/genealogy/person` | Drafted person profiles, structured dates/places/events, public-tree checks, and website corrections. |
| `@josh/genealogy/record` | Historical document citations, untouched scans/audio recordings, working copies, blind readings, settlements, disputes, and named people. |
| `@josh/genealogy/claim` | Relationship and fact claims, cited evidence, proof-rule checks, multi-judge verdicts, and review packets. |
| `@josh/genealogy/sign-off` | Owner-only claim approvals (including firsthand family knowledge) and send-backs. |
| `@josh/genealogy/tree` | Computed pedigree/descendant graph, app view snapshot, dead-end rankings across all probands, and Markdown person pages. |
| `@josh/genealogy/question` | Research questions, candidates, ranked leads, records to obtain, and investigator round/wake tracking. |
| `@josh/genealogy/chronicle` | Family stories kept separately from evidence, with living-person privacy checks. |
| `@josh/genealogy/index` | Cross-record indexes of enslaved people and shared witnesses/neighbors/surnames. |
| `@josh/genealogy/bulk` | Bulk draft ingestion and idempotent structured date/place/event upgrades. |
| `@josh/genealogy/search-history` | Cross-site search history lookup and manual search logging. |

### Queues, readers & orchestration

| Behavior type | Purpose |
| --- | --- |
| `@josh/genealogy/desk` | Research status summary, filing finished downloads, auto-settling unanimous blind readings, and waking investigators. |
| `@josh/genealogy/queue` | Shared per-site search and download job queue with deduplication and reprioritization. |
| `@josh/genealogy/runner` | Per-site sequential worker (`runner-<site>`) that respects per-host rests and holds. |
| `@josh/genealogy/reader` | Blind scan transcription worker with fallback providers and handout task management. |

### Archive & site adapters

| Behavior type | Purpose |
| --- | --- |
| `@josh/genealogy/archive-org` | Internet Archive item and full-text book search. |
| `@josh/genealogy/blm-land` | U.S. Bureau of Land Management federal land patents and township plats. |
| `@josh/genealogy/census-1950` | 1950 U.S. Census search and schedule downloads at NARA. |
| `@josh/genealogy/familysearch` | FamilySearch indexed record search, full-text book search, film stepping, and scan downloads. |
| `@josh/genealogy/findagrave` | Find a Grave memorial search, photo listing, and gravestone downloads. |
| `@josh/genealogy/fold3` | Fold3 military record search, service/pension file listing, and image downloads. |
| `@josh/genealogy/library-of-virginia` | Library of Virginia chancery causes, land patents/grants, and Northern Neck records. |
| `@josh/genealogy/loc-newspapers` | Library of Congress Chronicling America newspapers (through 1963). |
| `@josh/genealogy/missouri-heritage` | Missouri State Archives death certificates, early vital registers, soldiers, and land records. |
| `@josh/genealogy/national-archives` | U.S. National Archives Catalog and AAD databases (including NUMIDENT and WWII enlistments). |
| `@josh/genealogy/newspapers-com` | Newspapers.com search and full-page image downloads. |
| `@josh/genealogy/web-archive` | Generic public-archive search logging, page fetching, and file downloads with per-host rate limits. |

## Bundled App, Skill & Helper Binary

- **Family Tree app (`@josh/family-tree`)**: Interactive tree explorer (ancestors and descendants from any root), live records browser with scan/PDF/TIFF/audio viewer, corrections list, review queue with one-click approve/send-back, and privacy-checked family/public exports.
- **Agent skill (`genealogy`)**: Installs under `.agents/skills/genealogy/` with investigator, judge, Genealogical Proof Standard, and free-archive reference guides plus helper scripts (`run.py`, `enhance-scan.py`, `mine-text.py`).
- **Helper script (`files/closeups.py`)**: Shipped under `binaries:` and executed by `reader` via `uv run --script` to slice high-resolution scans and PDFs into overlapping close-ups for blind readers (pinned to `pillow==12.0.0` and `pymupdf==1.26.6`).

## Optional Integrations & External Commands

Nothing else is required to install and use the core behaviors and Family Tree app. Optional features invoke the following extensions or local host commands (all invoked directly with argument arrays, never via a shell):

- **`@swamp/agent-runner`**: Optional; used by `reader` when `provider: "claude"` to run sealed Claude blind readings.
- **`@josh/t3code`**: Optional; used by `desk` when `notifier.kind: "t3code"` to wake investigators in T3 Code threads.
- **`@josh/land-maps`**: Optional; referenced by the skill's `standards.md` for measuring distances between historical place names.
- **`uv`**: Required on `PATH` when running `@josh/genealogy/reader` to execute `files/closeups.py` for scan tiling.
- **Browser CLI (`~/.local/bin/browse`)**: Required only for browser-backed site behaviors (`familysearch`, `newspapers-com`, `fold3`, `findagrave`, `blm-land`, or `web-archive` with `browser: true`). Set `GENEALOGY_BROWSER` to point to a dedicated browser profile/relay/downloads folder, or leave unset to use your default paired browser and `~/Downloads`.
- **`codex` / `agy`**: Required only when configuring `@josh/genealogy/reader` with `provider: "codex"` or `provider: "antigravity"`.
- **Custom command (`provider: "command"` / `notifier.kind: "command"`)**: Runs an owner-configured program directly with validated argument arrays and JSON over stdin.

## License

MIT. See [LICENSE.md](LICENSE.md).

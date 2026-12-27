# `@josh/genealogy/archives`

Prebuilt archive site adapters for `@josh/genealogy/research`.

Every behavior implements the shared genealogy site contract (per-site and
per-host rate-limit holds, rests between requests, deduplicated search history,
hit verdicts via `mark` / `mark_batch`, and queued scan downloads).

## Install

```bash
swamp extension pull @josh/genealogy/archives
```

Enable all or a subset of sites on your `desk` behavior via its `sites`
setting:

```yaml
sites:
  - familysearch
  - fold3
  - findagrave
  - web-archive
```

## Included Behaviors

| Type | Archive | Access |
| --- | --- | --- |
| `@josh/genealogy/familysearch` | FamilySearch (indexed records, full-text books, film images) | Signed-in browser driver |
| `@josh/genealogy/fold3` | Fold3 (military service & pension files) | Signed-in browser driver |
| `@josh/genealogy/newspapers-com` | Newspapers.com (search & clipping downloads) | Signed-in browser driver |
| `@josh/genealogy/findagrave` | Find a Grave (memorials & photos) | Signed-in browser driver |
| `@josh/genealogy/census-1950` | 1950 U.S. Census (NARA) | Public API / downloads |
| `@josh/genealogy/archive-org` | Internet Archive (books & full-text search) | Public API |
| `@josh/genealogy/loc-newspapers` | Library of Congress Chronicling America | Public API |
| `@josh/genealogy/national-archives` | U.S. National Archives (Catalog & AAD/Numident) | Public HTTP |
| `@josh/genealogy/blm-land` | BLM General Land Office land patents | Browser driver |
| `@josh/genealogy/missouri-heritage` | Missouri Digital Heritage | Public HTTP |
| `@josh/genealogy/library-of-virginia` | Library of Virginia (Chancery & Land Office) | Public HTTP |

## Browser Driver Configuration

Browser-backed sites use the pluggable browser driver in `@josh/genealogy/research`:

- Default `browse` CLI: `GENEALOGY_BROWSER`, `GENEALOGY_BROWSER_BIN`,
  `GENEALOGY_BROWSER_PORT`, `GENEALOGY_BROWSER_DOWNLOADS`.
- Generic command driver: `GENEALOGY_BROWSER_DRIVER=command` +
  `GENEALOGY_BROWSER_COMMAND`.

# `@josh/genealogy/archives/library-of-virginia`

Library of Virginia archive adapter for `@josh/genealogy/research`.

Search Library of Virginia Chancery causes and Virginia Land Office patents/grants, inspect case files, and download scans (`search_chancery`, `open_case`, `search_land`, `download`).

## Install

```bash
swamp extension pull @josh/genealogy/archives/library-of-virginia
```

## Enable on `desk`

Add `library-of-virginia` to the `sites` list on your `@josh/genealogy/desk` behavior:

```yaml
sites:
  - library-of-virginia
  - web-archive
```

## Details

- **Behavior type:** `@josh/genealogy/archives/library-of-virginia`
- **Access:** Public HTTP
- **Methods:** `search_chancery`, `open_case`, `search_land`, `download`, `mark`, `mark_batch`
- **Inspect full schema:** `swamp behavior type describe @josh/genealogy/archives/library-of-virginia --compact --json`

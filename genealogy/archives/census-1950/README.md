# `@josh/genealogy/archives/census-1950`

1950 U.S. Census (NARA) archive adapter for `@josh/genealogy/research`.

Search the NARA 1950 U.S. Census index and download enumeration district population schedules (`search`, `download`).

## Install

```bash
swamp extension pull @josh/genealogy/archives/census-1950
```

## Enable on `desk`

Add `census-1950` to the `sites` list on your `@josh/genealogy/desk` behavior:

```yaml
sites:
  - census-1950
  - web-archive
```

## Details

- **Behavior type:** `@josh/genealogy/archives/census-1950`
- **Access:** Public HTTP API
- **Methods:** `search`, `download`, `mark`, `mark_batch`
- **Inspect full schema:** `swamp behavior type describe @josh/genealogy/archives/census-1950 --compact --json`

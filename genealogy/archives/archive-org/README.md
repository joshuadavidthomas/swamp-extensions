# `@josh/genealogy/archives/archive-org`

Internet Archive archive adapter for `@josh/genealogy/research`.

Search Internet Archive books and digitized county histories (`search`, `search_inside`) with rate-limited rests and search history deduplication.

## Install

```bash
swamp extension pull @josh/genealogy/archives/archive-org
```

## Enable on `desk`

Add `archive-org` to the `sites` list on your `@josh/genealogy/desk` behavior:

```yaml
sites:
  - archive-org
  - web-archive
```

## Details

- **Behavior type:** `@josh/genealogy/archives/archive-org`
- **Access:** Public HTTP API
- **Methods:** `search`, `search_inside`, `mark`, `mark_batch`
- **Inspect full schema:** `swamp behavior type describe @josh/genealogy/archives/archive-org --compact --json`

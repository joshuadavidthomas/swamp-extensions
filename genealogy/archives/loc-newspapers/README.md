# `@josh/genealogy/archives/loc-newspapers`

Library of Congress Chronicling America archive adapter for `@josh/genealogy/research`.

Search historical U.S. newspapers via the Library of Congress Chronicling America API (`search`) with date/state filters and search history deduplication.

## Install

```bash
swamp extension pull @josh/genealogy/archives/loc-newspapers
```

## Enable on `desk`

Add `loc-newspapers` to the `sites` list on your `@josh/genealogy/desk` behavior:

```yaml
sites:
  - loc-newspapers
  - web-archive
```

## Details

- **Behavior type:** `@josh/genealogy/archives/loc-newspapers`
- **Access:** Public HTTP API
- **Methods:** `search`, `mark`, `mark_batch`
- **Inspect full schema:** `swamp behavior type describe @josh/genealogy/archives/loc-newspapers --compact --json`

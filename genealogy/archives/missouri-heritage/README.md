# `@josh/genealogy/archives/missouri-heritage`

Missouri Digital Heritage archive adapter for `@josh/genealogy/research`.

Search Missouri Digital Heritage death certificates, soldiers database, early records, and land patents, open records, and download scans (`search`, `open_record`, `download`).

## Install

```bash
swamp extension pull @josh/genealogy/archives/missouri-heritage
```

## Enable on `desk`

Add `missouri-heritage` to the `sites` list on your `@josh/genealogy/desk` behavior:

```yaml
sites:
  - missouri-heritage
  - web-archive
```

## Details

- **Behavior type:** `@josh/genealogy/archives/missouri-heritage`
- **Access:** Public HTTP
- **Methods:** `search`, `open_record`, `download`, `mark`, `mark_batch`
- **Inspect full schema:** `swamp behavior type describe @josh/genealogy/archives/missouri-heritage --compact --json`

# `@josh/genealogy/archives/national-archives`

U.S. National Archives (NARA) archive adapter for `@josh/genealogy/research`.

Search the U.S. National Archives Catalog and Access to Archival Databases (AAD / Social Security Numident), open records/people, and download scans (`search`, `open_record`, `search_people`, `search_numident`, `open_person`, `download`).

## Install

```bash
swamp extension pull @josh/genealogy/archives/national-archives
```

## Enable on `desk`

Add `national-archives` to the `sites` list on your `@josh/genealogy/desk` behavior:

```yaml
sites:
  - national-archives
  - web-archive
```

## Details

- **Behavior type:** `@josh/genealogy/archives/national-archives`
- **Access:** Public HTTP
- **Methods:** `search`, `open_record`, `search_people`, `search_numident`, `open_person`, `download`, `mark`, `mark_batch`
- **Inspect full schema:** `swamp behavior type describe @josh/genealogy/archives/national-archives --compact --json`

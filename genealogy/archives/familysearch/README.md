# `@josh/genealogy/archives/familysearch`

FamilySearch archive adapter for `@josh/genealogy/research`.

Search FamilySearch indexed records and full-text digitized books, open transcript/film pages, and download scans (`search_records`, `search_text`, `open_page`, `open_image`, `download`).

## Install

```bash
swamp extension pull @josh/genealogy/archives/familysearch
```

## Enable on `desk`

Add `familysearch` to the `sites` list on your `@josh/genealogy/desk` behavior:

```yaml
sites:
  - familysearch
  - web-archive
```

## Details

- **Behavior type:** `@josh/genealogy/archives/familysearch`
- **Access:** Signed-in browser driver
- **Methods:** `search_records`, `search_text`, `open_page`, `open_image`, `download`, `mark`, `mark_batch`
- **Inspect full schema:** `swamp behavior type describe @josh/genealogy/archives/familysearch --compact --json`

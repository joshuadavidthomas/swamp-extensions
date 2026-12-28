# `@josh/genealogy/archives/fold3`

Fold3 Military Records archive adapter for `@josh/genealogy/research`.

Search Fold3 military service and pension files, list multi-page file images, and download scans (`search`, `open_file`, `download`).

## Install

```bash
swamp extension pull @josh/genealogy/archives/fold3
```

## Enable on `desk`

Add `fold3` to the `sites` list on your `@josh/genealogy/desk` behavior:

```yaml
sites:
  - fold3
  - web-archive
```

## Details

- **Behavior type:** `@josh/genealogy/archives/fold3`
- **Access:** Signed-in browser driver
- **Methods:** `search`, `open_file`, `download`, `mark`, `mark_batch`
- **Inspect full schema:** `swamp behavior type describe @josh/genealogy/archives/fold3 --compact --json`

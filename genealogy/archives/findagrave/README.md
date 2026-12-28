# `@josh/genealogy/archives/findagrave`

Find a Grave archive adapter for `@josh/genealogy/research`.

Search Find a Grave memorials, inspect attached headstone and document photos, and download images (`search`, `open_memorial`, `download`).

## Install

```bash
swamp extension pull @josh/genealogy/archives/findagrave
```

## Enable on `desk`

Add `findagrave` to the `sites` list on your `@josh/genealogy/desk` behavior:

```yaml
sites:
  - findagrave
  - web-archive
```

## Details

- **Behavior type:** `@josh/genealogy/archives/findagrave`
- **Access:** Signed-in browser driver
- **Methods:** `search`, `open_memorial`, `download`, `mark`, `mark_batch`
- **Inspect full schema:** `swamp behavior type describe @josh/genealogy/archives/findagrave --compact --json`

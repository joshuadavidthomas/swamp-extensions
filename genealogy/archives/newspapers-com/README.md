# `@josh/genealogy/archives/newspapers-com`

Newspapers.com archive adapter for `@josh/genealogy/research`.

Search Newspapers.com clippings and download page images (`search`, `download`) through the pluggable browser driver.

## Install

```bash
swamp extension pull @josh/genealogy/archives/newspapers-com
```

## Enable on `desk`

Add `newspapers-com` to the `sites` list on your `@josh/genealogy/desk` behavior:

```yaml
sites:
  - newspapers-com
  - web-archive
```

## Details

- **Behavior type:** `@josh/genealogy/archives/newspapers-com`
- **Access:** Signed-in browser driver
- **Methods:** `search`, `download`, `mark`, `mark_batch`
- **Inspect full schema:** `swamp behavior type describe @josh/genealogy/archives/newspapers-com --compact --json`

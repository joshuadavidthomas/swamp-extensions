# `@josh/genealogy/archives/blm-land`

BLM General Land Office archive adapter for `@josh/genealogy/research`.

Search and download U.S. Bureau of Land Management General Land Office land patents (`search`, `download`) through the pluggable browser driver.

## Install

```bash
swamp extension pull @josh/genealogy/archives/blm-land
```

## Enable on `desk`

Add `blm-land` to the `sites` list on your `@josh/genealogy/desk` behavior:

```yaml
sites:
  - blm-land
  - web-archive
```

## Details

- **Behavior type:** `@josh/genealogy/archives/blm-land`
- **Access:** Browser driver
- **Methods:** `search`, `download`, `mark`, `mark_batch`
- **Inspect full schema:** `swamp behavior type describe @josh/genealogy/archives/blm-land --compact --json`

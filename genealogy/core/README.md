# `@josh/genealogy/core`

Evidence-based genealogy data model, Genealogical Proof Standard (GPS) engine,
and Family Tree Swamp app. Works completely standalone with zero external CLIs,
browsers, or AI agent runners.

## Install

```bash
swamp extension pull @josh/genealogy/core
```

## Quick Start

```bash
# Draft a person, create a tree rooted at that person, and refresh the tree
swamp behavior run @josh/genealogy/person draft john-doe --input '{"name":"John Doe","status":"deceased"}'
swamp behavior create @josh/genealogy/tree tree --json
# Set `proband: john-doe` in the tree definition's globalArguments, then:
swamp behavior run tree refresh --json
```

## Included Behaviors

| Type | Purpose |
| --- | --- |
| `@josh/genealogy/person` | Person profiles (`status: "living" \| "deceased"`), typed events, public tree checks, correction notes |
| `@josh/genealogy/record` | Source citations, scan/audio attachments, blind & manual transcriptions, settlements, extracted name mentions |
| `@josh/genealogy/claim` | Relationship & identity proposals, cited evidence, GPS validation, multi-judge panels, review packets |
| `@josh/genealogy/sign-off` | Owner approvals (including firsthand family testimony) and send-backs |
| `@josh/genealogy/tree` | Multi-root pedigree computation (`proband` + `probands`), drafts, review lists, ranked dead ends, person pages |
| `@josh/genealogy/chronicle` | Narrative stories linked to people and records (never treated as proof) |
| `@josh/genealogy/index` | Cross-record enslaved-people and shared-name/witness clue indexes |
| `@josh/genealogy/bulk` | Dependency-ordered batch import (records → people → claims → chronicles) |

## Included App & Skill

- **Family Tree app** (`extensions/apps/family-tree`): Interactive pedigree
  viewer, person timelines, scan/citation inspector, sign-off queue, and
  JSON/CSV export (automatically excluding `living` people and non-shareable
  records from public exports).
  To enable the app in a Swamp repository served via `swamp serve`:

  ```bash
  swamp app list
  swamp app approve @josh/family-tree
  ```

  Grants follow the repository's `serve.yaml` rules: owners can run sign-off
  (`approve`, `send_back`), tree `refresh`, and person `mark_correction`;
  read-only viewers can browse and export within their granted scope.
- **`genealogy-core` skill**: GPS proof rules (`references/standards.md`) and
  behavior workflows.

## Companion Extensions

- `@josh/genealogy/research` — automated research desk, questions, queues,
  runners, blind scan readers, search history, `web-archive`, and starter
  workflows.
- `@josh/genealogy/readers/claude`, `@josh/genealogy/readers/codex`,
  `@josh/genealogy/readers/antigravity` — blind scan reader implementations of
  the reader contract (or plug in your own custom reader behavior).
- `@josh/genealogy/archives/*` — per-site archive adapters (`familysearch`,
  `fold3`, `newspapers-com`, `findagrave`, `census-1950`, `national-archives`,
  `blm-land`, `archive-org`, `loc-newspapers`, `missouri-heritage`,
  `library-of-virginia`).

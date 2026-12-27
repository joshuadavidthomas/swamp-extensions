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
# Draft a person and a source record, propose a claim, and refresh the tree
swamp behavior run @josh/genealogy/person draft john-doe --input '{"name":"John Doe","status":"deceased"}'
swamp behavior run @josh/genealogy/tree refresh tree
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
  GEDCOM/JSON/site export (automatically excluding `living` people from public
  exports).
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

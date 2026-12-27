---
name: genealogy-core
description: Manage evidence-based family history records, people, claims, chronicles, indexes, sign-offs, and the Family Tree app using @josh/genealogy/core.
---

# Genealogy Core

This repository stores family history as a proof-driven graph in Swamp. One
repository holds the entire family, and a tree can start from any person.

Inspect any behavior's exact methods and arguments with:

```bash
swamp behavior type describe @josh/genealogy/<type> --compact --json
```

Read saved data with `swamp data list <name>` and
`swamp data query 'behavior("<name>") && name == "<data>"' --select content`.

## Proof Standards

Read [references/standards.md](references/standards.md) before weighing sources
or proposing claims.

- A claim joins the official tree only when its cited evidence passes the rules
  and either independent judges all vote `proven` or the owner signs it off.
- Never round `probable` up to `proven`.
- Public trees and indexes are clues, never proof. Original records are
  evidence.
- Only the owner runs `sign-off` (never approve or send back claims without the
  owner's explicit instruction).

## Where Things Go

| What you have | Behavior & method |
| --- | --- |
| A person and timeline events | `person draft <id>` (`status: "living"` or `"deceased"`) |
| A clipping, scan, photo, letter, or recording | `record cite <name>`, `record attach <name>`, `record read <name>`, `record settle <name>`, `record list_names <name>` |
| A relationship or identity statement | `claim propose <name>`, `claim cite <name>`, `claim mark_ready <name>`, `claim verdict <name>`, `claim packet <name>` |
| Family stories or narratives (never evidence) | `chronicle write chronicle` |
| Owner approval or send-back | `sign-off approve sign-off` / `sign-off send_back sign-off` |
| Computed tree, drafts, review lists, dead ends | `tree refresh tree` |
| Cross-record enslaved-people and shared-name indexes | `index enslaved_people index`, `index shared_names index` |
| Batch import in dependency order | `bulk save <name>` |

## Living People & Privacy

- New profiles default to `status: "living"`. Set `status: "deceased"` once
  confirmed deceased.
- Never search online for living people; keep living details out of public
  exports (the Family Tree app automatically excludes living people from public
  exports).
- Firsthand family testimony (`firsthand: true` on `sign-off approve`) is valid
  for relatives the owner knew personally (parents, grandparents).

## Multi-Root Family Graph

- Keep all branches in one repository.
- Set `proband` on `tree` for the default root and `probands` for additional
  roots whose ancestors should appear in `deadEnds`.
- In the Family Tree app, any person on file can be viewed as the root via
  "View tree from here", and the owner can inspect scans, citations, and sign
  off claims directly.

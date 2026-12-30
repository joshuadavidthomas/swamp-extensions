# Standards

Research follows the Genealogical Proof Standard (Board for Certification of
Genealogists) and Elizabeth Shown Mills's evidence analysis (*Evidence
Explained*). Swamp automates mechanical checks; judgment belongs to you.

## Clue vs. settled original

Use this distinction everywhere:

- **Clue**: an index entry, abstract, OCR or automatic transcript, county
  history, public family tree, or secondhand family story. Clues point you
  toward records; they never prove a link.
- **Settled original**: an original record (or faithful scan/image of it) filed
  with a complete citation whose blind readings have been compared and settled
  in Swamp. Proof rests on **settled originals** (plus owner `firsthand`
  testimony for people the owner knew personally).

## The Genealogical Proof Standard

A conclusion is `proven` only when all five elements are met. Passing Swamp's
checks is necessary, not sufficient.

| Element | What Swamp enforces | What you must verify |
| --- | --- | --- |
| Reasonably exhaustive research | Records every search, blocks `go_cold` while leads or sites remain, requires a logged search and zero open free-online `to_get` items before `proven` | Identifying which record classes could answer the question for that time and place |
| Complete, accurate citations | Pairs each citation with its scan and excludes records lacking a repository, locator, or URL | Providing enough detail for another researcher to relocate the exact page |
| Analysis and correlation | Compares two blind readings of handwriting and deduplicates copies/multi-page documents | Verifying each named informant could actually know the fact, and correlating across records |
| Conflicts resolved | Blocks `proven` on unanswered contradictions, unruled-out rivals, or listed unread records | Finding and explicitly resolving conflicts and rival candidates |
| Written conclusion | Stores the written argument with the claim | Clear reasoning another researcher can audit |

## Sort evidence in three layers

Evaluate each layer independently — strength in one implies nothing about the
others.

1. **Source (original vs. derivative vs. authored):** Originals and faithful
   images come first. Indexes, abstracts, and transcripts are **clues** pointing
   to originals. County histories and public trees are authored conclusions:
   **clues**.
2. **Information (primary vs. secondary vs. undetermined):** Primary information
   comes from someone who witnessed the event or knew the people. Secondary
   information was told to them. When the informant is unknown, treat it as
   undetermined and omit `informed`. One record can mix layers — on a death
   certificate, the doctor had primary knowledge of death, while the parents'
   names may be a grandchild's guess.
3. **Evidence (direct vs. indirect vs. negative):** Direct evidence states the
   answer (and can still be wrong). Indirect evidence combines multiple facts.
   Negative evidence is meaningful silence — such as an heir omitted from a
   complete estate distribution — valid only when the record survives and should
   have named them.

Apply the same layers to family testimony:

- The owner's personal knowledge of parents or grandparents is `firsthand`
  primary evidence (equivalent to a will naming a child).
- A contemporaneous letter by a relative who knew the people counts as a direct
  statement even after everyone has died: cite it with `informed`, `knewThem`,
  and an `informant` explaining how they knew.
- Secondhand stories passed down about earlier generations are **clues** and
  reach `probable` at most without **settled originals**.

Examine neighbors, witnesses, bondsmen, and in-laws (FAN club) — they separate
people of the same name and point directly to records naming parents.

## Places

People named whatever landmark their listener recognized: a farm, a post office,
or the nearest market town. Two names covering the same few miles agree rather
than conflict, and do not justify lowering a vote.

- **Measure distance before calling a conflict.** If `@josh/land-maps/map` is
  installed, run `how_far`. Consider local geography: nearest store, doctor,
  church, or courthouse.
- **Unmapped names are normal.** Unincorporated settlements often used a family
  or store name or changed names later; save local names with `remember_place`
  and note who provided them.
- **Check historical dates.** County lines shifted, post offices opened and
  closed, and towns may postdate a birth recorded "in" them.
- **Record once and move on.** Store the most exact place in the tree and note
  alternate names.

Treat places as a genuine conflict when they are too far apart to stand for each
other, or when exact location is the sole separator between two namesakes (being
nearby never makes two people one).

## Ethics & stewardship

- Keep living people private; never research living people online.
- Name enslaved people wherever a record does, preserving original spelling and
  recording who held them.
- Preserve original scans and spelling, marking illegible words explicitly.
- Credit whoever did the work.

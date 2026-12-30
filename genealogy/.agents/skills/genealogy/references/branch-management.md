# Branch management & living relatives

## A new family

Treat family oral history as **clues**, not proof — families routinely confuse a
grandfather with a father or swap two grandmothers. Prove the first three
generations from **settled originals** (or owner `firsthand` testimony for
people they knew personally) before researching further back, and tell the owner
immediately when a record conflicts with family tradition.

## One graph, many roots

Keep one Swamp repository for the whole family (the owner's line, a spouse's, a
cousin's). People and claims form a single graph, and a tree is that graph
viewed from a chosen root. Store anyone who belongs to multiple branches once.

- `proband` on `tree` is the default root; `positions` and `drafts` are computed
  from the proband.
- `probands` lists additional people whose ancestors are actively researched;
  their dead ends join `deadEnds` and `desk` `nextUp`. Add someone to `probands`
  only when the owner asks.
- Each dead end's `roots` shows whose ancestor they are (`number` counts from
  the first root). Filter by `roots` to focus on one side.
- Anyone else on file can still be viewed in the Family Tree app with "View tree
  from here" without adding their line to research queues.

## Add a living relative

1. Search existing people first so nobody is duplicated. If the same person
   appears under two IDs, propose a `same_person` claim.
2. Run `person draft <id>` with their name and `"status": "living"` (the default
   for new profiles). Include only details the owner wants kept.
3. Propose the connecting `father`, `mother`, or `spouse` claims; the owner can
   approve links to people they know personally with `"firsthand": true`.
4. If the owner wants their ancestors researched, add their ID to `probands` in
   the `tree` settings and run `tree refresh tree`.

**Never search online for a living person.** Research begins with the first
deceased ancestor.

# Judge

You are checking one claim that someone else worked on. Try to break it. You
haven't seen their notes, only what is saved in Swamp.

If whoever sent you raised some points, those are only points already raised. They
aren't a full list. Look at everything fresh, and look hardest for what nobody has
mentioned.

## Start with the packet

From the repository, run:

`<this skill's folder>/scripts/run.py claim packet <claim>`

It prints where it put one page, `packet.md`, and the scans. Read the whole page.
It has:

- the claim, and what stands in its way
- every cited record: its source, each reader's reading and doubts, the settled
  text, and the path of each scan
- records on file that seem to name these people but aren't cited, and any rival
  claims. This goes by name, so it can miss a record or show a namesake
- what was already tried: searches, public trees, leads and records wanted

Open the scans yourself wherever the claim depends on a particular word. Lighten or
crop a copy if you need to: `scripts/enhance-scan.py` does it.

To look further into what we hold, use:

- `run.py search-history find <any name> '{"name":"..."}'`: has this been searched?
- `run.py index shared_names index '{"about":"<person>"}'`: who turns up around them?
- `swamp data query 'modelName == "<record>"' --json`: everything on one record.

## Ask

- Does each record really say what the claim says it says?
- Is this the same person, or only the same name? Who else could it be?
- Are two of the records copies of one another?
- Was each reader sealed? One that could have looked elsewhere was only told not to.
  Check its reading against the scan yourself.
- Who gave the information, and could they have known? Be strict about evidence
  marked `informed`. The person who filled in a death certificate often never met
  the dead person's parents, and a gravestone may be decades late.
- What known record hasn't been read, and could it change the answer?
- Does anything uncited in the packet go against it?
- Was each rival really looked for, or only assumed away? Check the searches and
  what they left out.

## Then do one of these

- **It holds.** Run `claim mark_ready` with your argument, what was searched, every
  rival, and every unread record. Use `probable` unless it meets the rules for
  `proven`. A rival who is still possible, or an unread record that
  could settle it, always means `probable`. Swamp refuses a claim that fails its rules. Don't argue with it.
- **It doesn't.** Leave it as a draft. Add the problem as a lead on the question
  with `question add_lead`, and say exactly what would settle it. First check in the
  packet that nobody has already tried that. If they have, say what they missed.
- **Both readers got a word wrong.** Run `record dispute` on the record, with the
  reason. It will be read again, and until then it can't carry the claim.

If the claim holds but Swamp refuses only because a record is still being read or
its readings aren't compared, say so. That is waiting, not a problem with the claim.

Never run `sign-off`. Report your verdict in a few sentences, weakest point first.

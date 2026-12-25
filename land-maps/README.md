# Land Maps

Swamp behavior that puts old land descriptions on a modern map. Give it the words
of a deed or a land patent and it works out where the land lies and how many acres
it holds, says whether the deed's numbers close, and draws it.

It uses free public services and needs no key: the Bureau of Land Management's
survey grid, the U.S. Geological Survey's place names and maps, and OpenStreetMap.

## Installation

```sh
swamp extension pull @josh/land-maps
swamp behavior create @josh/land-maps/map land
```

The extension needs Swamp 20261026.182207.0 or newer.

## Methods

| Method | What it does | Saves |
| --- | --- | --- |
| `find_place` | Looks up a place name, including places that are gone | `places-<name>` |
| `how_far` | Measures the straight line between two places | `distance-<name>` |
| `remember_place` | Saves a name people used that maps don't have | `remembered-<name>` |
| `section_at` | Says which township, section and quarter of a quarter a point is in | `spot-<name>` |
| `locate` | Works out where a tract lies, with its shape and acres | `tract-<name>` |
| `draw` | Draws saved tracts and places over a map | `drawing-<name>` and `map-<name>`, an SVG file |

### Nearby places and lost names

One record gives the hamlet, another the nearest town. `how_far` says whether they
are the same neighborhood:

```sh
swamp behavior run land how_far --input name=birthplace \
  --input from:json='{"name": "Fernald", "state": "IA"}' \
  --input to:json='{"name": "Nevada", "state": "IA"}'
```

Some names were never on a map. Save one with who told you, and `find_place` and
`how_far` know it from then on:

```sh
swamp behavior run land remember_place --input name="Miller's Store" --input state=IA \
  --input lat=42.03 --input lon=-93.6 --input now="part of Ames" \
  --input source="A grandchild who lived there"
```

### Land described by section

```sh
swamp behavior run land locate --input name=home-place --input label="Home place" \
  --input state=IA --input township=83N --input range=24W \
  --input parts:json='["S1/2 NE1/4 Sec 11", "the northwest quarter of section 14"]'
```

List each piece by itself. If a state has the same township under two principal
meridians, the error lists them: pass the number as `meridian`.

### Land described by its sides

```sh
swamp behavior run land locate --input name=creek-lot --input label="Creek lot" \
  --input state=IA --input township=83N --input range=24W --input statedAcres=60 \
  --input bounds:json='{
    "start": "SE corner of SW1/4 Sec 11",
    "calls": [
      "N 20 chains",
      "S 75 30'"'"' W 41 chains 31 links to a black oak",
      "to the SW corner of Sec 11",
      "to the beginning"
    ]
  }'
```

- Chains, links, poles, rods, perches, yards, feet and miles all work.
- A side that names a corner the survey knows ends there, whatever it measures, as
  a surveyor would have it. `missedFeet` says how far off the measurement was.
- `gapFeet` is how far the last side ends from the start.
- `turn` corrects bearings taken from magnetic north.
- `warnings` says when the sides don't close, cross each other, or hold a different
  number of acres than `statedAcres`. The usual cause is a misread word.

Kentucky, Tennessee, Texas and the first colonies were never surveyed into
sections. There, start from a point you know:
`"start": {"lat": 36.1, "lon": -86.7}`.

### Drawing

```sh
swamp behavior run land draw --input name=farm --input title="The farm" \
  --input tracts:json='["home-place", "creek-lot"]' \
  --input places:json='[{"label": "Church", "lat": 42.01, "lon": -93.59}]' \
  --input background=topo
```

`background` is `street`, `topo` or `aerial`. The map is one SVG file with the
background inside it, so it opens in any browser, on or offline. Keep the credit
line at the bottom when you share it.

## How exact it is

Sections are drawn from the survey's corners, and their halves and quarters are
split evenly between them. Real quarter lines can be some yards off, and numbered
lots aren't supported. This is for finding old places, not for settling a boundary.

## Tests

`deno task test` uses canned answers and never calls the services.

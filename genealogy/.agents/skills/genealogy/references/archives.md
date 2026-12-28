# Archives and their traps

What each archive holds, and what to run for it, is in
[free-archives.md](free-archives.md). This is what goes wrong.

Carried over from earlier research. Sites change, so check anything that behaves
oddly. If a site refuses, limits or blocks us, stop there and save the record with
`question add_to_get`. Never search for a living person, and never type the
owner's details into a form.

## Anywhere

- A failed download can be a small web page named `.jpg`. `record attach` refuses
  those.
- Adults, women especially, often gave ages 2 to 4 years too young. Don't drop a
  match over that. Check spouse, children and address.
- Days and months get swapped (03/04 and 04/03), and dates slip by a month or ten
  days between a gravestone, an obituary and a tree. Prefer the record made at the
  time.
- No results may mean the place or years aren't covered. Check that before you log
  "nothing found".

## United States

**1950 census (National Archives).** The queue runs it, as `census-1950`.

- Big cities are listed as `Chicago, Cook`, their suburbs as `Cook`.
- The site matches any one word of a name. Ours keeps only pages where one line has
  them all, give or take a letter, so a search can look through hundreds of pages and
  save two.
- The names were read by software, which misses short and cursive ones, and a wife or
  child is often listed with no surname. Search the head of the household. If that
  fails, find the street address elsewhere and give `district`.
- Read the sample lines at the foot of the sheet. They give parents' birthplaces,
  the home in 1949, schooling and income.

**Find a Grave.** The queue runs it, as `findagrave`.

- The site ignores a place it can't match, and searches everywhere. Ours looks the
  place up first and stops if it isn't there. Write it as `Any County, Ohio`.
- The only year ranges that work are 1, 3, 5, 10 and 25.
- People with no known dates drop out of a search by year. Try again without years,
  or with `cemetery`.
- Look at photos marked "Other". People add death certificates and clippings. The
  marks are often wrong, so a portrait can be marked "Grave". Look at the photo.
- A memorial lists all its photos at once. If `photosMissing` isn't 0, the site held
  some back, so ask the owner to look at the page.
- Compare the stone with the typed heading. The photo is the evidence, and the
  heading, biography and family links are clues.

**Deaths and military graves.**

- The public NUMIDENT file stops at deaths in 2007. Married women are under the last
  name they gave, so try each surname. Not everyone who died is in it.
- Missouri's death certificates are matched on the name as an index typed it. Try
  `relative` with the father's name when a child or a wife can't be found.
- The VA grave locator covers private cemeteries only from about 1997.

**Land, state and local.**

- `blm-land` wants the name's words standing together, so a middle initial hides a
  patent. Try with and without one before you turn to `loose`.
- A patent is dated when Washington signed it, often a year or more after the sale.
- Virginia's chancery index matches surnames exactly. Try spellings, or `match`. The
  year is when the cause ended, and it can have run for decades.
- County histories on Archive.org give moves and family stories, and get dates
  wrong by a year to five. Books on loan can't be searched inside.
- FamilySearch full-text search reads many deeds, wills and court books that have
  no index. There is a behavior for it.

## Australia and New Zealand

- **Trove:** read every column of the page, not only the first. Give one
  `l-decade=` at a time, and pair `l-year=` with it. Articles after about 1954 are
  often listed but not shown.
- **GenealogySA:** birth registrations end in 1928. The same marriage book and page
  under both surnames confirms a couple.
- **Victoria births, deaths and marriages:** a trailing `*` finds short forms, such
  as `Eliz*`.
- **Ryerson Index:** short given names match inside longer ones, so `Ann` finds
  `Hannah`.
- **First World War:** the UNSW AIF Project is free. National Archives of Australia
  service files can be read online.

## United Kingdom and Ireland

- **FreeBMD:** births, marriages and deaths from 1837. Check how complete the year
  is.
- **Probate Search:** first names are matched one or the other, so filter.
- **Irish census, 1901 and 1911:** `https://api-census.nationalarchives.ie/census/query`.
  **1926:** `https://c26-api.nationalarchives.ie/api/census/query_c26a`. For double
  names such as Mary Ann, get everyone with the surname and filter.
- **IrishGenealogy.ie:** civil and church registers.

## Poland and Germany

- Prussian civil registration began on 1 October 1874. Before that, look in church
  registers.
- **Poznan Project:** marriages from 1800 to 1899. Two parishes can share a name, so
  check the county.
- **Geneteka** may give made-up rows to scripts. Ask the owner to check it in a
  browser.
- **PomGenBaza** (West Prussia and Pomerania) and **BASIA** (Poznań, Kalisz, Konin,
  Gniezno, Leszno): check that the parish is covered first.
- **Genealogia w Archiwach:** many Evangelical books have no date, so a filter by
  year hides them.
- **westpreussen.de** lists which archive holds which church book and years.
- A FamilySearch title can begin with a place. "Wedding" is a district of Berlin.

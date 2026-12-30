# US archives: site recipes, traps, and state repositories

Recipes and known traps for built-in site behaviors and US free archives. For
Australia, New Zealand, UK, Ireland, Poland, and Germany, see
[archives-intl.md](archives-intl.md).

## General rules & cross-site traps

- **Using `web-archive`:** Run `open_page` on search/results URLs (`form` for
  POST forms), always follow with `log_search` (even when `total: 0`), and queue
  `download` with the image/PDF URL, an `id`, and `fileAs`. Pass
  `"browser": true` only on entries marked **browser** (browser slots are shared
  and slower). On host refusal, move on and record `question add_to_get` if the
  record needs manual access.
- **HTML disguised as `.jpg`:** Failed downloads sometimes return small HTML
  error pages with `.jpg` extensions; `record attach` rejects them.
- **Age & date drift:** Adults (especially women) often reported ages 2–4 years
  younger; correlate by spouse, children, and residence. Day/month swaps
  (`03/04` vs `04/03`) and 10–30 day slips occur between gravestones,
  obituaries, and trees — prefer contemporaneous **settled originals**.
- **Verify coverage before logging absence:** Zero hits may reflect missing
  years or counties rather than absence.
- **Privacy:** Never search for a living person or submit owner details in forms.

## Quick lookup

| Looking for | Start with |
| --- | --- |
| Parents of someone alive after 1936 | `national-archives search_numident` (`application`) |
| Death since ~1910 | State death certificates, then `findagrave` and newspapers |
| Farm location & arrival | `blm-land` (federal-land states) or state land grants |
| Will, estate, or land division | `familysearch search_text`, then county/state court archives |
| Military service | `national-archives search`, `fold3`, then state cards/pensions |

**Federal-land states (use `blm-land`):** AL, IA, KS, MS, MO, and most of OH.
**State-land states (use state grant offices):** GA, KY, MD, NC, SC, PA, TN, VA.

## Built-in site behaviors (recipes & traps)

- **FamilySearch (`familysearch`):**
  - `search_records` searches indexed censuses, marriages, and vital records
    (`givenName`, `surname`, optional `place`, `from`, `to`, `eventType`,
    `collectionId`, `spouseSurname`).
  - Always follow relevant `1:1:` hits with `open_record`
    (`run.py archives/familysearch open_record familysearch '{"ark":"1:1:..."}'`
    or queue `open_record` if held) to extract household details, film/NARA
    publication/roll/page/line metadata, the `3:1:` `imageArk`, and any
    `restricted` notice.
    - `imageArk` present & `restricted: null` → immediately queue `download`
      with `id: imageArk` and `fileAs` (only `3:1:` ARKs download).
    - FamilySearch held or `imageArk: null` (with `restricted: null`) → fetch
      the extracted NARA roll/page via `archive-org` or `web-archive`.
    - `restricted` present (affiliate library / FamilySearch Center / contract
      restriction) → add `question add_to_get` with `access: "in_person"` or
      `"order"`. Work all `open`/`browser` items yourself; Swamp blocks
      `question release --blockedBy` and `proven` verdicts while free online
      `to_get` items remain open.
  - `search_text` searches unindexed handwritten deeds, wills, and court books;
    `open_page` retrieves the automatic transcript (**clue**), `open_image`
    steps by image number within the same film (estimate page jump, then step
    by one), and `queue add` `download` saves the scan for blind reading.
- **Find a Grave (`findagrave`):**
  - `search` (`last` + `place` or `cemetery`), then `open_memorial` (lists all
    photos and types), then queue `download` for stone photos and anything
    marked `Other` (often death certificates or clippings).
  - *Traps:* Write `place` as `Any County, Ohio` (unmatched places fail fast).
    Valid year ranges are `1, 3, 5, 10, 25`; undated stones drop out of year
    searches (retry without years or with `cemetery`). Photo labels are often
    wrong (inspect the image). If `photosMissing > 0`, ask the owner to check
    the page. The gravestone photo is evidence; typed headings, bios, and family
    links are **clues**.
- **Fold3 (`fold3`):**
  - `search` (`name`, optional `war`). A `file/...` hit is a full service or
    pension packet — pass its number to `open_file`, then queue `download` for
    the relevant images.
- **1950 US Census (`census-1950`):**
  - `search` (`name`, `state`, `county`), then queue `download` with line
    numbers in `part`.
  - *Traps:* Big cities use `Chicago, Cook`; suburbs use `Cook`. The site
    matches any name word; our behavior filters to lines containing all words
    (give or take a letter). Software OCR misses short/cursive names and
    omitted wife/child surnames — search the household head, or find the street
    address elsewhere and pass `district`. Read the sample lines at the foot of
    the sheet (parents' birthplaces, 1949 residence, schooling, income).
- **National Archives (`national-archives`):**
  - Catalog: `search`, `open_record` (lists images), queue `download`.
    Revolutionary War pensions use `"within": "300022"` (most files are not
    indexed by name).
  - AAD databases: `search_numident` (SS applications, deaths, claims — stops at
    2007 deaths; try every married surname; coverage is incomplete).
    `search_people` queries any AAD file by number (WWII Army enlistments: files
    `893` and `929`, surname first in `NAME`); `open_person` returns the full
    row.
- **Bureau of Land Management (`blm-land`):**
  - `search` patents by name or survey plats by state/county; `download` saves
    the PDF.
  - *Traps:* Contiguous words are required, so a middle initial hides a patent
    (try with and without before `loose`). Patent date is Washington signature
    date, often a year+ after land sale.
- **Library of Congress Newspapers (`loc-newspapers`):** Historic US newspapers.
- **Archive.org (`archive-org`):** County histories and digitized books.
  *Traps:* County histories are **clues** (dates frequently drift 1–5 years);
  books on loan have no searchable text.
- **Missouri State Archives (`missouri-heritage`):**
  - `search` with `collection`: `deaths` (certificates from 1910 naming
    parents), `early-births`, `early-deaths` (pre-1910, partial counties),
    `soldiers`, `land`.
  - *Traps:* Death certificates match typed index names — use `relative` with
    the father's or mother's name when a child or wife misses.
- **Library of Virginia (`library-of-virginia`):**
  - `search_chancery` (estate/debt suits naming full families) → `open_case` →
    `download`; `search_land` (patents from 1623, Northern Neck, WV, early KY).
  - *Traps:* Chancery surnames match exactly (try variants or `match`); the year
    listed is when the cause ended, sometimes decades after filing.

## US nationwide web archives (`web-archive`)

- [HathiTrust](https://babel.hathitrust.org/cgi/ls) (**browser**): full-text
  books absent from Archive.org.
- [Sanborn maps](https://www.loc.gov/collections/sanborn-maps/) (**browser**):
  building-level town lot maps.
- [Digital Public Library of America](https://dp.la/): cross-state library
  search when the holding institution is unknown.
- [Civil War Soldiers and Sailors](https://www.nps.gov/civilwar/soldiers-and-sailors-database.htm):
  names and units (both sides) pointing to service files.
- [VA grave locator](https://gravelocator.cem.va.gov/): national cemeteries and
  government headstones (private cemeteries covered only from ~1997).
- [BIRLS](https://www.birls.org/): deceased veterans with birth, death, and
  service dates.
- [Southern Campaigns pensions](https://revwarapps.org/) (**browser**):
  transcribed southern Revolutionary War pensions (**clues**; verify scans).
- [Ellis Island / Port of New York](https://heritage.statueofliberty.org/):
  passenger arrivals (images require a free account).
- [Quaker meetings](https://quakermeetings.com/): meeting locations and where
  minutes are held.

## US state web archives (`web-archive`)

- **Alabama:**
  - [Dept. of Archives and History](https://digital.archives.alabama.gov/):
    soldiers, Confederate pensions/censuses, 1867 voter registration, newspapers
    (public CONTENTdm JSON API:
    `/digital/api/search/collection/all/searchterm/<q>/field/all/mode/exact/conn/and/maxRecords/<n>`).
  - [UA Libraries Digital Collections / Hoole](https://digitalcollections.libraries.ua.edu/digital/):
    237 public CONTENTdm collections (manuscripts, family papers, diaries, West
    AL/Tuscaloosa; public JSON API `/digital/api/collections` and
    `/digital/api/search/...`).
  - [AlabamaMosaic](https://www.alabamamosaic.org/) (**browser**): statewide
    library search.
  - [Samford University](https://digitalcollections.samford.edu/): Baptist
    church minutes.
- **Georgia:** [Virtual Vault](https://vault.georgiaarchives.org/) (county
  records, land lotteries, marriages, Confederate pensions);
  [Georgia Historic Newspapers](https://gahistoricnewspapers.galileo.usg.edu/).
- **Iowa:** [State Historical Society](https://history.iowa.gov/) (holdings &
  requests); [Iowa Heritage](https://www.iowaheritage.org/) (scans).
- **Kansas:** [Kansas Historical Society](https://www.kansashistory.gov/)
  (indexes, censuses, newspapers); [Kansas Memory](https://www.kansasmemory.gov/)
  (letters, photos, papers).
- **Kentucky:** [Land Office](https://sos.ky.gov/land/Pages/default.aspx)
  (VA/KY patents, warrants, court orders);
  [ExploreUK](https://exploreuk.uky.edu/) (**browser**, newspapers & family
  papers); [KDLA](https://kdla.ky.gov/) (county/court holdings).
- **Maryland:** [State Archives](https://msa.maryland.gov/) &
  [guide](http://guide.msa.maryland.gov/) (probate, early settlers);
  [MDLandRec](https://mdlandrec.net/) (deeds since 1600s; requires owner's free
  account).
- **Mississippi:** [MDAH](https://da.mdah.ms.gov/) (Confederate pensions, tax
  rolls, state censuses); [Itawamba Historical Society](https://itawambahistory.org/index2.html)
  (**browser**, volunteer indexes — **clues** only, locate originals).
- **Missouri:** `missouri-heritage` (above), plus
  [Missouri Digital Heritage](https://www.sos.mo.gov/mdh/) and
  [Missouri Digital Newspapers](https://shsmo.org/collections/newspapers/mdnp).
- **North Carolina:** [Digital Collections](https://digital.ncdcr.gov/) (Bibles,
  wills, Rev War pay vouchers); [Land Grants](https://www.nclandgrants.com/)
  (chain bearers were often sons);
  [Colonial and State Records](https://docsouth.unc.edu/csr/) (to 1790);
  [DigitalNC](https://www.digitalnc.org/) (newspapers, city directories).
- **Ohio:** [Death index](https://resources.ohiohistory.org/death/)
  (**browser**, partial 1913–1970; certificates ordered);
  [Ohio Memory](https://ohiomemory.org/) (newspapers & local collections).
- **Pennsylvania:** [State Archives](https://www.pa.gov/agencies/phmc/pa-state-archives/research-online)
  (land warrants, patents, military cards);
  [Digital Archives](https://digitalarchives.powerlibrary.org/papd/) (scans);
  [Newspaper Archive](https://panewsarchive.psu.edu/) (**browser**).
- **South Carolina:** [Online Records Index](https://archivesindex.sc.gov/)
  (plats, wills, grants, pensions, many with scans);
  [Historical Newspapers](https://historicnewspapers.sc.edu/).
- **Tennessee:** [TSLA](https://sos.tn.gov/tsla) (guides & orders);
  [TSLA Indexes](https://tslaindexes.tn.gov/) (deaths, Supreme Court, pensions
  — start here for burned counties);
  [Tennessee Virtual Archive](https://teva.contentdm.oclc.org/) (**browser**,
  maps, Bibles, photos); [McClung Collection](https://cmdc.knoxlib.org/) (East
  TN).
- **Virginia:** `library-of-virginia` (above), plus
  [Virginia Chronicle](https://virginiachronicle.com/) (**browser**,
  newspapers).

## Adding an archive

Test a new URL once with `web-archive open_page`, then add one entry under its
state/country noting what it holds and whether it requires **browser**. Sites
queried frequently can be wrapped as a dedicated archive behavior (copy
`missouri_heritage.ts` as a template).

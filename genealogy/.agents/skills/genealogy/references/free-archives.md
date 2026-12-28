# Free archives, and how to use each

What each place holds and what to run for it. Traps are in [archives.md](archives.md).
Every link was opened on 24 December 2026 unless it says otherwise.

**Behavior** names something to run. Everything else goes through `web-archive`:

1. `open_page` on the site's search or results address keeps its words and links. A
   form that posts takes `form`.
2. `log_search`, every time, also with `"total":0`. The next agent then finds it with
   `search-history find`.
3. Queue `download` with the picture's own address, an `id` you make up, and `fileAs`.

Entries marked **browser** refused a plain request. Give them `"browser":true`. Don't
give it to the others: it is slower and takes turns with everything else in the
browser. If a site refuses even so, the hold is for that host alone. Go on with
another, and use `question add_to_get` if the record matters.

## Which to try

| Looking for | Try |
| --- | --- |
| Parents of someone alive after 1936 | `national-archives search_numident`, kind `application` |
| A death since about 1910 | the state's certificates, then `findagrave` and newspapers |
| Where a farm was, and when they came | `blm-land`, or the state's own grants in a state that was never federal land |
| A will, estate or land divided among heirs | `familysearch search_text`, then the state's court records |
| A soldier | `national-archives search`, `fold3`, then the state's own cards and pensions |

Alabama, Iowa, Kansas, Mississippi, Missouri and most of Ohio were federal land, so first sales
are at the BLM. Georgia, Kentucky, Maryland, the Carolinas, Pennsylvania, Tennessee
and Virginia granted their own.

## United States, everywhere

- **National Archives Catalog.** Behavior: `national-archives`. `search`, then
  `open_record` for the list of pictures, then queue `download`. Revolutionary War
  pensions are `"within":"300022"`. Most files aren't listed by name.
- **National Archives databases (AAD).** Behavior: `national-archives`.
  `search_numident` covers Social Security applications, deaths and claims.
  `search_people` takes any other file by its number and its own field titles. Army
  enlistments of the Second World War are files 893 and 929, with the surname first in
  `NAME`. `open_person` gives the whole row.
- **1950 census.** Behavior: `census-1950`.
- **Bureau of Land Management.** Behavior: `blm-land`. `search` finds patents by name, or
  survey plats by state and county. `download` saves the PDF.
- **Library of Congress newspapers.** Behavior: `loc-newspapers`.
- **Archive.org**, for county histories. Behavior: `archive-org`.
- **[HathiTrust](https://babel.hathitrust.org/cgi/ls)** (browser): books Archive.org
  doesn't have, searched by their full text.
- **[Sanborn maps](https://www.loc.gov/collections/sanborn-maps/)** (browser): what stood
  on a town lot, building by building.
- **[Digital Public Library of America](https://dp.la/)**: one search over many states'
  libraries. Use it when you don't know who holds something.
- **[Civil War Soldiers and Sailors](https://www.nps.gov/civilwar/soldiers-and-sailors-database.htm)**:
  names and units, both sides. A pointer to the service file.
- **[VA grave locator](https://gravelocator.cem.va.gov/)**: burials in national
  cemeteries, and government stones elsewhere.
- **[BIRLS](https://www.birls.org/)**: dead veterans, with dates of birth, death and service.
- **[Southern Campaigns pensions](https://revwarapps.org/)** (browser): typed-out
  Revolutionary War pensions from the southern states.
- **[Ellis Island and the port of New York](https://heritage.statueofliberty.org/)**:
  arrivals. Pictures need a free account.
- **[Quaker meetings](https://quakermeetings.com/)**: which meeting was where and who
  holds its minutes.

## United States, by state

**Alabama**
- [Department of Archives and History](https://digital.archives.alabama.gov/): soldiers,
  Confederate pensions and censuses, voter registration of 1867, and state newspapers
  (public CONTENTdm JSON API at `/digital/api/search/collection/all/searchterm/<q>/field/all/mode/exact/conn/and/maxRecords/<n>`).
- [University of Alabama Libraries Digital Collections / Hoole Special Collections](https://digitalcollections.libraries.ua.edu/digital/)
  (formerly Acumen): 237 public CONTENTdm collections covering Hoole manuscripts, family
  papers, diaries, West Alabama / Tuscaloosa records, photos, and yearbooks (public JSON
  API at `/digital/api/collections` and `/digital/api/search/...`, no auth/WAF).
- [AlabamaMosaic](https://www.alabamamosaic.org/) (browser): one search over the state's
  libraries.
- [Samford University](https://digitalcollections.samford.edu/): Baptist church minutes.

**Georgia**
- [Virtual Vault](https://vault.georgiaarchives.org/): county records, land lottery plats,
  marriages and Confederate pensions.
- [Georgia Historic Newspapers](https://gahistoricnewspapers.galileo.usg.edu/): full text.

**Iowa**
- [State Historical Society](https://history.iowa.gov/): what is held and how to ask.
- [Iowa Heritage](https://www.iowaheritage.org/): scans from the state's libraries.

**Kansas**
- [Kansas Historical Society](https://www.kansashistory.gov/): name indexes, censuses and
  newspapers.
- [Kansas Memory](https://www.kansasmemory.gov/): letters, photographs and papers.

**Kentucky**
- [Land Office](https://sos.ky.gov/land/Pages/default.aspx): Virginia and Kentucky
  patents, warrants and county court orders.
- [ExploreUK](https://exploreuk.uky.edu/) (browser): newspapers and family papers.
- [Libraries and Archives](https://kdla.ky.gov/): court and county records held.

**Maryland**
- [State Archives](https://msa.maryland.gov/) and its
  [guide](http://guide.msa.maryland.gov/): probate, early settlers, and what is online.
- [Land records](https://mdlandrec.net/): deeds since the 1600s. Needs the owner's free
  account.

**Mississippi**
- [Department of Archives and History](https://da.mdah.ms.gov/): Confederate pensions,
  tax rolls and state censuses.
- [Itawamba Historical Society](https://itawambahistory.org/index2.html) (browser):
  volunteers' indexes. Marriage Books 1 to 4 and 6, chancery cases 1836 to 1900, early
  deeds, 1880 and 1900 censuses, stock marks and veterans. Typed copies, so look for the
  original of anything you use.

**Missouri**
- State Archives. Behavior: `missouri-heritage`. `search` takes `collection`:
  `deaths` (certificates since 1910, with parents), `early-births` and `early-deaths`
  (before 1910, some counties), `soldiers` and `land`. `relative` looks for a
  certificate by the father's or mother's name.
- [Missouri Digital Heritage](https://www.sos.mo.gov/mdh/): the rest of its collections.
- [Missouri Digital Newspapers](https://shsmo.org/collections/newspapers/mdnp).

**North Carolina**
- [Digital Collections](https://digital.ncdcr.gov/): family Bibles, wills, Revolutionary
  pay vouchers.
- [Land grants](https://www.nclandgrants.com/): grants and surveys. Chain bearers were
  often sons.
- [Colonial and State Records](https://docsouth.unc.edu/csr/): full text to 1790.
- [DigitalNC](https://www.digitalnc.org/): newspapers and city directories.

**Ohio**
- [Death index](https://resources.ohiohistory.org/death/) (browser): some years between
  1913 and 1970. The certificates are ordered.
- [Ohio Memory](https://ohiomemory.org/): newspapers and local collections.

**Pennsylvania**
- [State Archives](https://www.pa.gov/agencies/phmc/pa-state-archives/research-online):
  land warrants, patents and military cards.
- [Digital Archives](https://digitalarchives.powerlibrary.org/papd/): scans from the same
  archive and the state library.
- [Newspaper Archive](https://panewsarchive.psu.edu/) (browser).

**South Carolina**
- [Online Records Index](https://archivesindex.sc.gov/): plats, wills, grants and pension
  papers by name, many with scans.
- [Historical Newspapers](https://historicnewspapers.sc.edu/).

**Tennessee**
- [State Library and Archives](https://sos.tn.gov/tsla): guides, and what can be ordered.
- [Its indexes](https://tslaindexes.tn.gov/): one search over deaths, Supreme Court cases,
  pensions and more. For a county whose courthouse burned, start here.
- [Tennessee Virtual Archive](https://teva.contentdm.oclc.org/) (browser): maps, Bible
  records and photographs.
- [McClung collection](https://cmdc.knoxlib.org/): East Tennessee.

**Virginia**
- Library of Virginia. Behavior: `library-of-virginia`. `search_chancery` finds court
  causes over estates and debts, which name whole families, then `open_case` and
  `download`. `search_land` finds patents since 1623, later grants and the Northern
  Neck, West Virginia and early Kentucky included.
- [Virginia Chronicle](https://virginiachronicle.com/) (browser): newspapers.

## Other countries

- **Australia:** [Trove](https://trove.nla.gov.au/) (browser), newspapers.
  [RecordSearch](https://recordsearch.naa.gov.au/) (browser), service and immigration files.
- **Austria, Germany, Poland:** [Matricula](https://data.matricula-online.eu/en/), church
  registers, mostly Catholic.
- **England and Wales:** [FreeBMD](https://www.freebmd.org.uk/),
  [FreeREG](https://www.freereg.org.uk/) and [FreeCEN](https://www.freecen.org.uk/) (browser),
  typed-out civil indexes, parish registers and censuses.
  [Probate search](https://probatesearch.service.gov.uk/), wills since 1858.
- **Germany:** [Local family books](https://ofb.genealogy.net/) (browser). A clue, not the
  register. [Baden-Württemberg](https://www.landesarchiv-bw.de/) and
  [Hesse](https://arcinsys.hessen.de/), state archives with emigrants.
- **Ireland:** [Censuses](https://nationalarchives.ie/collections/search-the-census/),
  [civil and church registers](https://www.irishgenealogy.ie/) (browser) and
  [Catholic parish registers](https://registers.nli.ie/) (browser), pictures with no name
  index.
- **New Zealand:** [Papers Past](https://paperspast.natlib.govt.nz/), newspapers.
- **Poland:** [Szukaj w Archiwach](https://www.szukajwarchiwach.gov.pl/en), state archives.
- **Wales:** [National Library](https://www.library.wales/), wills before 1858,
  [newspapers](https://newspapers.library.wales/) and
  [tithe maps](https://places.library.wales/) (all browser).

**Not confirmed.** These didn't answer on 24 December 2026, by script or in the browser: the
[DAR's ancestor search](https://services.dar.org/public/dar_research/search/),
[The National Archives' Discovery](https://discovery.nationalarchives.gov.uk/) for the
UK, [Library and Archives Canada](https://recherche-collection-search.bac-lac.gc.ca/eng/Home/Index)
and [PRONI's wills](https://apps.proni.gov.uk/DCAL_PRONI_WillsCalendar/) for Northern
Ireland. [Scottish maps](https://maps.nls.uk/) want a person to answer a puzzle first.

## Adding one

Open it once with `open_page`. Then add a line under its state or country: the link,
what it holds, and whether it needs the browser. An archive used often enough to
want its own search can get a behavior. Copy `missouri_heritage.ts` in the extension.

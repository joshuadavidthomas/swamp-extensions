# International archives: links and traps

Use `web-archive` (`open_page`, mandatory `log_search`, queued `download`) for
every site below, passing `"browser": true` only where marked **browser**. See
[archives-us.md](archives-us.md) for cross-site traps (HTML `.jpg` errors, age
and date drift, coverage checks) and built-in site behaviors.

## Australia and New Zealand

- **[Trove](https://trove.nla.gov.au/)** (**browser**, AU newspapers): Read
  every column of the page, not just the first. Pass one `l-decade=` at a time
  paired with `l-year=`. Articles after ~1954 are often listed without text.
- **[RecordSearch / NAA](https://recordsearch.naa.gov.au/)** (**browser**, AU
  service & immigration files): WWI service files are readable online; pair with
  the free UNSW AIF Project for WWI units.
- **GenealogySA:** Birth registrations end in 1928; matching marriage book and
  page numbers under both surnames confirms a couple.
- **Victoria BDM:** A trailing `*` matches abbreviations (e.g., `Eliz*`).
- **Ryerson Index:** Short given names match substrings inside longer names
  (`Ann` matches `Hannah`).
- **[Papers Past](https://paperspast.natlib.govt.nz/)** (NZ newspapers).

## United Kingdom and Ireland

- **[FreeBMD](https://www.freebmd.org.uk/)**, **[FreeREG](https://www.freereg.org.uk/)**,
  and **[FreeCEN](https://www.freecen.org.uk/)** (**browser**): volunteer
  civil indexes (from 1837), parish registers, and censuses (**clues**; check
  year completeness before concluding absence).
- **[Probate Search](https://probatesearch.service.gov.uk/)** (England & Wales
  wills from 1858): matches either given name independently, so filter results.
- **Ireland censuses:** [Web search](https://nationalarchives.ie/collections/search-the-census/)
  or APIs:
  - 1901 & 1911: `https://api-census.nationalarchives.ie/census/query`
  - 1926: `https://c26-api.nationalarchives.ie/api/census/query_c26a`
  - *Trap:* For double given names (e.g., `Mary Ann`), fetch everyone with the
    surname and filter locally.
- **[IrishGenealogy.ie](https://www.irishgenealogy.ie/)** (**browser**): civil
  and church registers.
- **[NLI Catholic Parish Registers](https://registers.nli.ie/)** (**browser**):
  unindexed register images.
- **Wales ([National Library of Wales](https://www.library.wales/),
  [newspapers](https://newspapers.library.wales/),
  [tithe maps](https://places.library.wales/))** (all **browser**): pre-1858
  wills, newspapers, and tithe maps.
- **Manual/restricted UK, Canada & NI sites:** [Scottish maps](https://maps.nls.uk/)
  require human CAPTCHA solving; [DAR ancestor search](https://services.dar.org/public/dar_research/search/),
  [UK TNA Discovery](https://discovery.nationalarchives.gov.uk/),
  [Library and Archives Canada](https://recherche-collection-search.bac-lac.gc.ca/eng/Home/Index),
  and [PRONI wills](https://apps.proni.gov.uk/DCAL_PRONI_WillsCalendar/) may
  fail automated access — record `question add_to_get` if blocked.

## Poland, Germany, and Austria

- Prussian civil registration began on **1 October 1874**; before that date,
  search church registers.
- **[Matricula](https://data.matricula-online.eu/en/)** (AT/DE/PL): digitized
  church registers, mostly Catholic.
- **[Local family books / OFB](https://ofb.genealogy.net/)** (**browser**, DE):
  authored compilations — **clues**, not the original register.
- **[Baden-Württemberg](https://www.landesarchiv-bw.de/)** &
  **[Hesse](https://arcinsys.hessen.de/)**: German state archives with
  emigration records.
- **[Szukaj w Archiwach](https://www.szukajwarchiwach.gov.pl/en)** (Poland
  state archives).
- **Poznan Project:** Marriages 1800–1899; multiple parishes share names, so
  verify the county.
- **Geneteka:** May serve fabricated rows to automated scripts — ask the owner
  to check in a browser (`question add_to_get`).
- **PomGenBaza** (West Prussia/Pomerania) & **BASIA** (Poznań, Kalisz, Konin,
  Gniezno, Leszno): check parish coverage before logging absence.
- **Genealogia w Archiwach:** Many Evangelical books lack dates, so year filters
  hide them.
- **westpreussen.de:** Inventory of which archive holds each church book and its
  date span.
- **FamilySearch German titles:** Titles can start with a place name — e.g.,
  "Wedding" is a district of Berlin, not a marriage record.

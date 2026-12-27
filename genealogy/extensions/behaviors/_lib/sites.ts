import type { z } from "npm:zod@4";
import type { Job } from "./jobs.ts";
import { behavior as archiveOrg } from "../archive_org.ts";
import { behavior as census1950 } from "../census_1950.ts";
import { behavior as familysearch } from "../familysearch.ts";
import { behavior as findagrave } from "../findagrave.ts";
import { behavior as blmLand } from "../blm_land.ts";
import { behavior as fold3 } from "../fold3.ts";
import {
  behavior as libraryOfVirginia,
  laneFor as virginiaLane,
} from "../library_of_virginia.ts";
import { behavior as locNewspapers } from "../loc_newspapers.ts";
import { behavior as missouriHeritage } from "../missouri_heritage.ts";
import {
  behavior as nationalArchives,
  laneFor as nationalLane,
} from "../national_archives.ts";
import { behavior as newspapersCom } from "../newspapers_com.ts";
import { behavior as webArchive } from "../web_archive.ts";
import { laneOf } from "./http.ts";

type Site = {
  type: string;
  /** What the queue may run, and how to check its arguments. */
  jobs: Record<string, z.ZodType>;
  /**
   * Which of its hosts a job is for, when it covers several. Each has holds of
   * its own, so one that refuses us doesn't stop the others.
   */
  lane?: (job: Pick<Job, "method" | "arguments">) => string;
};

export type SiteRegistry = Record<string, Site>;

export const SITES: SiteRegistry = {
  "familysearch": {
    type: familysearch.type,
    jobs: {
      search_records: familysearch.methods.search_records.arguments,
      search_text: familysearch.methods.search_text.arguments,
      open_page: familysearch.methods.open_page.arguments,
      open_image: familysearch.methods.open_image.arguments,
      download: familysearch.methods.download.arguments,
    },
  },
  "newspapers-com": {
    type: newspapersCom.type,
    jobs: {
      search: newspapersCom.methods.search.arguments,
      download: newspapersCom.methods.download.arguments,
    },
  },
  "fold3": {
    type: fold3.type,
    jobs: {
      search: fold3.methods.search.arguments,
      open_file: fold3.methods.open_file.arguments,
      download: fold3.methods.download.arguments,
    },
  },
  "findagrave": {
    type: findagrave.type,
    jobs: {
      search: findagrave.methods.search.arguments,
      open_memorial: findagrave.methods.open_memorial.arguments,
      download: findagrave.methods.download.arguments,
    },
  },
  "census-1950": {
    type: census1950.type,
    jobs: {
      search: census1950.methods.search.arguments,
      download: census1950.methods.download.arguments,
    },
  },
  "archive-org": {
    type: archiveOrg.type,
    jobs: {
      search: archiveOrg.methods.search.arguments,
      search_inside: archiveOrg.methods.search_inside.arguments,
    },
  },
  "loc-newspapers": {
    type: locNewspapers.type,
    jobs: { search: locNewspapers.methods.search.arguments },
  },
  "national-archives": {
    type: nationalArchives.type,
    jobs: {
      search: nationalArchives.methods.search.arguments,
      open_record: nationalArchives.methods.open_record.arguments,
      search_people: nationalArchives.methods.search_people.arguments,
      search_numident: nationalArchives.methods.search_numident.arguments,
      open_person: nationalArchives.methods.open_person.arguments,
      download: nationalArchives.methods.download.arguments,
    },
    lane: ({ method }) => nationalLane(method),
  },
  "blm-land": {
    type: blmLand.type,
    jobs: {
      search: blmLand.methods.search.arguments,
      download: blmLand.methods.download.arguments,
    },
  },
  "missouri-heritage": {
    type: missouriHeritage.type,
    jobs: {
      search: missouriHeritage.methods.search.arguments,
      open_record: missouriHeritage.methods.open_record.arguments,
      download: missouriHeritage.methods.download.arguments,
    },
  },
  "library-of-virginia": {
    type: libraryOfVirginia.type,
    jobs: {
      search_chancery: libraryOfVirginia.methods.search_chancery.arguments,
      open_case: libraryOfVirginia.methods.open_case.arguments,
      search_land: libraryOfVirginia.methods.search_land.arguments,
      download: libraryOfVirginia.methods.download.arguments,
    },
    lane: (job) => virginiaLane(job.method, job.arguments.id),
  },
  // Any other archive, by address.
  "web-archive": {
    type: webArchive.type,
    jobs: {
      open_page: webArchive.methods.open_page.arguments,
      download: webArchive.methods.download.arguments,
    },
    lane: (job) => laneOf(String(job.arguments.url)),
  },
};

/** The sites someone could be looked for on. web-archive isn't one place. */
export const PLACES = Object.keys(SITES).filter((s) => s !== "web-archive");

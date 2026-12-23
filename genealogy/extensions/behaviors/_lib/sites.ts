import type { z } from "npm:zod@4";
import { behavior as archiveOrg } from "../archive_org.ts";
import { behavior as census1950 } from "../census_1950.ts";
import { behavior as familysearch } from "../familysearch.ts";
import { behavior as findagrave } from "../findagrave.ts";
import { behavior as fold3 } from "../fold3.ts";
import { behavior as locNewspapers } from "../loc_newspapers.ts";
import { behavior as newspapersCom } from "../newspapers_com.ts";

type Site = {
  type: string;
  /** What the queue may run, and how to check its arguments. */
  jobs: Record<string, z.ZodType>;
  /** Seconds to leave between jobs. */
  pause: { search: number; download: number };
};

const BROWSER = { search: 5, download: 15 };
const API = { search: 2, download: 5 };

export const SITES: Record<string, Site> = {
  "familysearch": {
    type: familysearch.type,
    jobs: {
      search_text: familysearch.methods.search_text.arguments,
      open_page: familysearch.methods.open_page.arguments,
      download: familysearch.methods.download.arguments,
    },
    pause: BROWSER,
  },
  "newspapers-com": {
    type: newspapersCom.type,
    jobs: {
      search: newspapersCom.methods.search.arguments,
      download: newspapersCom.methods.download.arguments,
    },
    pause: BROWSER,
  },
  "fold3": {
    type: fold3.type,
    jobs: {
      search: fold3.methods.search.arguments,
      download: fold3.methods.download.arguments,
    },
    pause: BROWSER,
  },
  "findagrave": {
    type: findagrave.type,
    jobs: {
      search: findagrave.methods.search.arguments,
      open_memorial: findagrave.methods.open_memorial.arguments,
      download: findagrave.methods.download.arguments,
    },
    pause: BROWSER,
  },
  "census-1950": {
    type: census1950.type,
    jobs: {
      search: census1950.methods.search.arguments,
      download: census1950.methods.download.arguments,
    },
    pause: API,
  },
  "archive-org": {
    type: archiveOrg.type,
    jobs: {
      search: archiveOrg.methods.search.arguments,
      search_inside: archiveOrg.methods.search_inside.arguments,
    },
    pause: API,
  },
  "loc-newspapers": {
    type: locNewspapers.type,
    jobs: { search: locNewspapers.methods.search.arguments },
    pause: API,
  },
};

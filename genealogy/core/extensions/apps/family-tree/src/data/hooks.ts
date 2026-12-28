import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useDataChanges,
  useMethodRun,
  useRequest,
  useSwamp,
} from "@swamp-club/app-sdk/react";
import {
  changedSince,
  ownedBy,
  queryAll,
  TYPE,
  viewQuery,
} from "./queries.ts";
import {
  byOwner,
  type ClaimDetail,
  type JsonValue,
  readClaim,
  readRecord,
  type RecordDetail,
  type SavedCorrection,
  type Stored,
} from "./stored.ts";
import { readView, type View } from "./view.ts";
import type { Basis } from "../review/seen.ts";

export type SignOffInputs =
  | {
    claims: string[];
    note?: string;
    firsthand?: boolean;
    seen: Record<string, Basis | null>;
  }
  | {
    claim: string;
    reason: string;
    seen: Record<string, Basis | null>;
  };

const RESEARCH = [TYPE.person, TYPE.claim, TYPE.record, TYPE.signOff];

/** Research saves many things in a row. Wait for a pause before looking again. */
function useSettled(version: number, ms: number): number {
  const [settled, setSettled] = useState(version);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(version), ms);
    return () => clearTimeout(timer);
  }, [version, ms]);
  return settled;
}

export type Tree = {
  view: View | null;
  /** The tree behavior's own name. */
  name: string;
  loading: boolean;
  error: string | null;
  retry: () => void;
  /** Something was saved after the tree was last rebuilt. */
  stale: boolean;
};

export function useTree(): Tree {
  const { data, loading, error, refetch } = useRequest("data.query", {
    predicate: viewQuery,
    limit: 5,
  });
  const { version } = useDataChanges({ types: [TYPE.tree] });
  const settled = useSettled(version, 700);
  useEffect(() => {
    if (settled > 0) refetch();
  }, [settled, refetch]);

  const stored = data?.data.results[0];
  const view = useMemo(
    () => readView(stored?.content as JsonValue),
    [stored],
  );

  const newer = useRequest("data.query", {
    predicate: changedSince(view?.at ?? ""),
    select: "modelName",
    limit: 1,
  }, { enabled: view !== null });
  const research = useDataChanges({ types: RESEARCH });
  const quiet = useSettled(research.version, 2000);
  const { refetch: lookAgain } = newer;
  useEffect(() => {
    if (quiet > 0) lookAgain();
  }, [quiet, lookAgain]);

  return {
    view,
    name: stored?.modelName ?? "tree",
    loading,
    error,
    retry: refetch,
    stale: (newer.data?.data.total ?? 0) > 0,
  };
}

export type QueryAllState = {
  data: Stored[] | null;
  error: string | null;
  refetch: () => void;
};

type QueryState = {
  predicate: string;
  data: Stored[] | null;
  error: string | null;
};

const EMPTY_QUERY: QueryState = { predicate: "", data: null, error: null };

const errorMessage = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause);

const failedQuery = (
  was: QueryState,
  predicate: string,
  error: string,
): QueryState => ({
  predicate,
  data: was.predicate === predicate ? was.data : null,
  error,
});

/** Loads every page of a `data.query` predicate without truncating at a single page. */
export function useQueryAll(predicate: string): QueryAllState {
  const { client, connected } = useSwamp();
  const [state, setState] = useState<QueryState>(EMPTY_QUERY);
  const [again, setAgain] = useState(0);
  const refetch = useCallback(() => setAgain((n) => n + 1), []);

  useEffect(() => {
    if (!connected) return;
    let current = true;
    const onDone = (data: Stored[]) => {
      if (current) setState({ predicate, data, error: null });
    };
    const onFail = (cause: unknown) => {
      if (current) {
        setState((was) => failedQuery(was, predicate, errorMessage(cause)));
      }
    };
    void queryAll(client, predicate).then(onDone, onFail);
    return () => {
      current = false;
    };
  }, [client, connected, predicate, again]);

  const fresh = state.predicate === predicate;
  return {
    data: fresh ? state.data : null,
    error: fresh ? state.error : null,
    refetch,
  };
}

export type Details = {
  claims: Map<string, ClaimDetail>;
  records: Map<string, RecordDetail>;
};
export type LoadedDetails = {
  details: Details | null;
  error: string | null;
  loading: boolean;
  reload: () => void;
};
/** Names in one question, since each record brings its transcriptions along. */
const AT_ONCE = 40;

/** Claims in full, with every record they cite, kept up to date. */
export function useDetails(
  claims: readonly string[],
  extraRecords: readonly string[] = [],
): LoadedDetails {
  const { client, connected } = useSwamp();
  const claimsKey = [...claims].sort().join("\0");
  const extraKey = [...extraRecords].sort().join("\0");
  const key = `${claimsKey}\x01${extraKey}`;
  const names = useMemo(
    () => (claimsKey ? claimsKey.split("\0") : []),
    [claimsKey],
  );
  const extra = useMemo(
    () => (extraKey ? extraKey.split("\0") : []),
    [extraKey],
  );
  const [state, setState] = useState<
    { key: string; details: Details | null; error: string | null }
  >({ key: "", details: null, error: null });
  const [again, setAgain] = useState(0);
  const [loading, setLoading] = useState(false);
  const reload = useCallback(() => setAgain((n) => n + 1), []);

  useEffect(() => {
    if (!connected) return;
    let current = true;
    const load = async (type: "claim" | "record", all: string[]) => {
      const found: Stored[] = [];
      for (let i = 0; i < all.length; i += AT_ONCE) {
        found.push(
          ...await queryAll(client, ownedBy(type, all.slice(i, i + AT_ONCE))),
        );
      }
      return byOwner(found);
    };
    (async () => {
      setLoading(true);
      try {
        const claimData = await load("claim", names);
        const read = new Map(
          names.flatMap((name) => {
            const data = claimData.get(name);
            return data ? [[name, readClaim(name, data)] as const] : [];
          }),
        );
        const cited = [
          ...new Set([
            ...[...read.values()].flatMap((c) =>
              c.evidence.map((e) => e.record)
            ),
            ...extra,
          ]),
        ];
        const recordData = await load("record", cited);
        const records = new Map(
          [...recordData].map(([name, data]) => [name, readRecord(name, data)]),
        );
        if (current) {
          setState({ key, details: { claims: read, records }, error: null });
        }
      } catch (reason) {
        if (current) {
          setState((was) => ({
            key,
            details: was.key === key ? was.details : null,
            error: reason instanceof Error ? reason.message : String(reason),
          }));
        }
      } finally {
        if (current) setLoading(false);
      }
    })();
    return () => {
      current = false;
    };
  }, [client, connected, key, names, extra, again]);

  const { changes } = useDataChanges({ types: [TYPE.claim, TYPE.record] });
  const { details } = state;
  const heard = useRef(0);
  useEffect(() => {
    if (!details) return;
    const ours = changes.some((c) =>
      c.cursor > heard.current &&
      (details.claims.has(c.behavior) || details.records.has(c.behavior))
    );
    if (!ours) return;
    const timer = setTimeout(() => {
      heard.current = changes.at(-1)?.cursor ?? heard.current;
      reload();
    }, 600);
    return () => clearTimeout(timer);
  }, [changes, details, reload]);

  const fresh = state.key === key;
  return {
    details: fresh ? details : null,
    error: fresh ? state.error : null,
    loading: loading || !fresh,
    reload,
  };
}

/** Runs one of the methods in app.yaml, on whatever this family calls it. */
export function useMethods(treeName: string) {
  const { run } = useMethodRun();
  const { client } = useSwamp();
  const signOffName = useRef<string | null>(null);

  const refresh = useCallback(() =>
    run({
      modelIdOrName: TYPE.tree,
      typeArg: TYPE.tree,
      definitionName: treeName,
      methodName: "refresh",
      inputs: {},
    }), [run, treeName]);

  const signOff = useCallback(
    async (
      methodName: "approve" | "send_back",
      inputs: SignOffInputs,
    ) => {
      if (signOffName.current === null) {
        const { data } = await client.request<
          { data: { results: { modelName: string }[] } }
        >("data.query", {
          predicate:
            `modelType == "${TYPE.signOff}" && specName == "decision"`,
          limit: 1,
        });
        signOffName.current = data.results[0]?.modelName ?? "sign-off";
      }
      return await run({
        modelIdOrName: TYPE.signOff,
        typeArg: TYPE.signOff,
        definitionName: signOffName.current,
        methodName,
        // The method can't see who is signed in. Swamp saves that beside it.
        inputs: { ...inputs, by: "the owner, in the family tree app" },
      });
    },
    [client, run],
  );
  const markCorrection = useCallback(
    (
      { person, name }: SavedCorrection,
      status: SavedCorrection["status"],
    ) =>
      run({
        modelIdOrName: TYPE.person,
        typeArg: TYPE.person,
        definitionName: person,
        methodName: "mark_correction",
        inputs: { correction: name, status },
      }),
    [run],
  );
  return { refresh, signOff, markCorrection };
}

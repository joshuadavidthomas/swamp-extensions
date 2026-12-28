import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useDataChanges, useSwamp } from "@swamp-club/app-sdk/react";
import { TYPE } from "../data/queries.ts";
import type { View } from "../data/view.ts";
import { buildList, type FiledRecord } from "./list.ts";
import { type Kept, RowKeeper } from "./load.ts";
import { noteReader } from "./who.ts";

export type RecordList = {
  /** Null until something has wanted it and it has loaded. */
  list: FiledRecord[] | null;
  error: string | null;
  retry: () => void;
  /** Load it and keep it up to date, until the function returned is called. */
  want: () => () => void;
};

const TYPES = [TYPE.record, TYPE.claim, TYPE.person];

/** Every saved record. Nothing is asked for until a page wants it. */
export function useRecordList(view: View): RecordList {
  const { client } = useSwamp();
  const [users, setUsers] = useState(0);
  const active = users > 0;
  const want = useCallback(() => {
    setUsers((n) => n + 1);
    return () => setUsers((n) => n - 1);
  }, []);

  const [{ kept, error }, setState] = useState<
    { kept: Kept | null; error: string | null }
  >({ kept: null, error: null });
  const keeper = useRef<RowKeeper | null>(null);
  useEffect(() => {
    const mine = new RowKeeper(
      client,
      (kept, error) => setState({ kept, error }),
    );
    keeper.current = mine;
    return () => mine.stop();
  }, [client]);
  // Coming back to it asks only for what was saved meanwhile.
  useEffect(() => {
    if (active) void keeper.current?.refresh();
  }, [active, client]);

  const { version, changes } = useDataChanges({
    types: TYPES,
    enabled: active,
  });
  const heard = useRef(0);
  useEffect(() => {
    if (version === 0) return;
    const gone = changes.some((c) =>
      c.cursor > heard.current && c.change !== "saved"
    );
    heard.current = changes.at(-1)?.cursor ?? heard.current;
    keeper.current?.later(gone);
  }, [version, changes]);

  const inNote = useMemo(() => {
    const read = noteReader(view.people);
    const known = new Map<string, string[]>();
    return (note: string) => {
      const found = known.get(note) ?? read(note);
      known.set(note, found);
      return found;
    };
  }, [view.people]);
  const list = useMemo(() => {
    if (!kept) return null;
    const sameAs = new Map(view.people.map((p) => [p.id, p.sameAs ?? p.id]));
    return buildList(kept, (id) => sameAs.get(id) ?? id, inNote);
  }, [kept, view.people, inNote]);
  const retry = useCallback(() => void keeper.current?.refresh(), []);
  return { list, error, retry, want };
}

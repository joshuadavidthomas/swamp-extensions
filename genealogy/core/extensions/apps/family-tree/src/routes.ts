export type Route = {
  page: "tree" | "outline" | "review" | "corrections" | "records";
  person: string | null;
  /** The record that is open on the Records page. */
  record: string | null;
  /** Whose tree it is. Null for the default. */
  root: string | null;
};
/** The address of a page in the tree now showing, or in the `root` given. */
export type LinkTo = (to: Partial<Route>) => string;

/**
 * `/`, `/people/<id>`, `/outline`, `/outline/people/<id>`, `/review`,
 * `/corrections`, `/records` and `/records/<id>`. Any of them can follow
 * `/from/<id>`, for a tree that starts from someone else. The dashboard drops a
 * query on reload, so it has to be in the path.
 */
export function readPath(path: string): Route {
  let parts = path.split("/").filter(Boolean);
  let root: string | null = null;
  if (parts[0] === "from") {
    if (parts[1]) root = decode(parts[1]);
    parts = parts.slice(2);
  }
  if (parts[0] === "review" || parts[0] === "corrections") {
    return { page: parts[0], person: null, record: null, root };
  }
  if (parts[0] === "records") {
    const record = parts[1] ? decode(parts[1]) : null;
    return { page: "records", person: null, record, root };
  }
  const page = parts[0] === "outline" ? "outline" : "tree";
  const [people, id] = page === "outline" ? parts.slice(1) : parts;
  return {
    page,
    person: people === "people" && id ? decode(id) : null,
    record: null,
    root,
  };
}

function decode(id: string): string {
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

export function pathOf({ page, person, record, root }: Route): string {
  const from = root ? `/from/${encodeURIComponent(root)}` : "";
  const where = page === "tree" ? "" : `/${page}`;
  let who = "";
  if (person && (page === "tree" || page === "outline")) {
    who = `/people/${encodeURIComponent(person)}`;
  } else if (record && page === "records") {
    who = `/${encodeURIComponent(record)}`;
  }
  return `${from}${where}${who}` || "/";
}

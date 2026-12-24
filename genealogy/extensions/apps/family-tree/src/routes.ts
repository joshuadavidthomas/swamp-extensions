export type Route = {
  page: "tree" | "outline" | "review";
  person: string | null;
};

/** `/`, `/people/<id>`, `/outline`, `/outline/people/<id>` and `/review`. */
export function readPath(path: string): Route {
  const parts = path.split("/").filter(Boolean);
  if (parts[0] === "review") return { page: "review", person: null };
  const page = parts[0] === "outline" ? "outline" : "tree";
  const [people, id] = page === "outline" ? parts.slice(1) : parts;
  return { page, person: people === "people" && id ? decode(id) : null };
}

function decode(id: string): string {
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

export const pathOf = ({ page, person }: Route): string =>
  page === "review"
    ? "/review"
    : `${page === "outline" ? "/outline" : ""}${
      person ? `/people/${encodeURIComponent(person)}` : ""
    }` || "/";

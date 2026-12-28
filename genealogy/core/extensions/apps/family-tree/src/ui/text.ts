import type { ViewPerson } from "../data/view.ts";

const year = (date?: string) =>
  date?.match(/(?<!\d)(?:1[0-9]{3}|20[0-9]{2})(?!\d)/)?.[0];

/** "1801–1870", keeping "about" and saying when it is a baptism or burial. */
export function lifespan(person: ViewPerson): string {
  const one = (moment: ViewPerson["born"], stand: string, sign: string) => {
    const found = year(moment?.date);
    if (!found) return "";
    const about = /\b(about|abt|circa|ca?\.|before|bef|by|after|aft|between|bet|or)\b|\bca?\.|\?/i
        .test(moment!.date!)
      ? "c. "
      : "";
    return `${moment!.type === stand ? sign : ""}${about}${found}`;
  };
  const born = one(person.born, "baptism", "bap. ");
  const died = one(person.died, "burial", "bur. ");
  const isLiving = person.status === "living";
  if (!born && !died) return isLiving ? "Living" : "No dates";
  if (isLiving) return `Born ${born || "?"}, living`;
  return `${born || "?"}–${died || "?"}`;
}

const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const moment = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});
const shown = (format: Intl.DateTimeFormat, at: string) => {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? at : format.format(date);
};
export const dayText = (at: string) => shown(day, at);
export const timeText = (at: string) => shown(moment, at);

/** For comparing: no capitals and no accents. */
export const plain = (text: string) =>
  text.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
export const words = (text: string) => text.replaceAll("_", " ");
export const upper = (text: string) =>
  text ? text[0].toUpperCase() + text.slice(1) : text;
export const count = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

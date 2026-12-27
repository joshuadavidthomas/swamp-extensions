import { Network } from "lucide-react";
import { useAppLink } from "@swamp-club/app-sdk/react";
import { cn } from "@swamp-club/ui";

export function TreeLink(
  { to, name, children, className, onFocus, onPick }: {
    to: string;
    name: string;
    children?: React.ReactNode;
    className?: string;
    onFocus?: () => void;
    onPick?: () => void;
  },
) {
  const link = useAppLink(to);
  return (
    <a
      {...link}
      title={`View tree from here — ${name}`}
      aria-label={`View tree from here — ${name}`}
      className={cn(
        "inline-flex shrink-0 cursor-pointer items-center justify-center gap-1 rounded-md p-1.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        className,
      )}
      onFocus={onFocus}
      onClick={(event) => {
        event.stopPropagation();
        link.onClick(event);
        if (event.defaultPrevented) onPick?.();
      }}
    >
      <Network aria-hidden className="size-4 -rotate-90" />
      {children}
    </a>
  );
}

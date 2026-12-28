import { useState } from "react";
import { ChevronRight } from "lucide-react";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@swamp-club/ui";

/** A heading that opens. */
export function Fold(
  { title, children, open: first = false, onOpen }: {
    title: React.ReactNode;
    children: React.ReactNode;
    open?: boolean;
    onOpen?: () => void;
  },
) {
  const [open, setOpen] = useState(first);
  return (
    <Collapsible
      open={open}
      onOpenChange={(now) => {
        setOpen(now);
        if (now) onOpen?.();
      }}
    >
      <CollapsibleTrigger className="group flex w-full cursor-pointer items-center gap-1.5 rounded-sm py-1.5 text-left text-sm font-semibold focus-visible:ring-3 focus-visible:ring-ring focus-visible:outline-none">
        <ChevronRight
          aria-hidden
          className="size-4 shrink-0 transition-transform group-data-[state=open]:rotate-90"
        />
        {title}
      </CollapsibleTrigger>
      <CollapsibleContent className="pt-1 pb-2">{children}</CollapsibleContent>
    </Collapsible>
  );
}

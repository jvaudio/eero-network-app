import { cn } from "~/lib/utils";

export function AppWordmark({ className, compact = false }: { className?: string; compact?: boolean }) {
  return (
    <span className={cn("min-w-0 truncate tracking-tight", className)} title={compact ? "Eero Network App" : undefined}>
      {compact && <span className="sr-only">Eero Network App</span>}
      <span aria-hidden={compact || undefined}>
        <span className="font-bold">Eero</span>
        {!compact && <> <span className="font-medium text-muted-foreground">Network App</span></>}
      </span>
    </span>
  );
}

import { cn } from "~/lib/utils";

export function AppWordmark({ className }: { className?: string }) {
  return <span className={cn("min-w-0 truncate font-bold tracking-tight", className)}>Meshly</span>;
}

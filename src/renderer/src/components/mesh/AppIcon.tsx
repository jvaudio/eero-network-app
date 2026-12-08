import { MESHLY_MARK } from "@shared/brand";
import { cn } from "~/lib/utils";

/** The in-app mark uses semantic theme colors so it reads on every theme. */
export function AppIcon({ className, tile = true }: { className?: string; tile?: boolean }) {
  return (
    <svg aria-hidden viewBox="0 0 256 256" className={cn("inline-block shrink-0 text-app-icon-foreground", className)}>
      {tile && <rect x="7" y="7" width="242" height="242" rx="54" className="fill-app-icon" />}
      <path d={MESHLY_MARK.path} fill="none" stroke="currentColor" strokeWidth={MESHLY_MARK.stroke} strokeLinecap="round" strokeLinejoin="round" />
      {MESHLY_MARK.nodes.map(([cx, cy, r]) => <circle key={cx} cx={cx} cy={cy} r={r} fill="currentColor" />)}
    </svg>
  );
}

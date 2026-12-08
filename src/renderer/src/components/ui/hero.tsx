// The page header (hero) every page opens with, from
// docs/design/design-system.md (Layout, Page header) and mockups 01 to 08:
// icon top-aligned with the title (never an avatar), a status line, key facts, then
// the actions in a row at the bottom. Big figures, gauges or a QR block sit
// on the right (`aside`). Both columns are pinned to the top, never centred
// against each other, so a tall aside does not push the title down.
import type { LucideIcon } from "lucide-react";
import type * as React from "react";

import { cn } from "~/lib/utils";

import { ButtonSizeContext, HERO_BUTTON_SIZE } from "./button";

type PageHeaderProps = Omit<React.ComponentProps<"div">, "title"> & {
  title: React.ReactNode;
  /** A lucide icon for a neutral 64px tile, or any node (the app icon on Settings). Never an avatar (design-system.md). */
  icon?: LucideIcon | React.ReactNode;
  /** The line under the title: usually a <Status> then muted context. */
  status?: React.ReactNode;
  /** Key facts, usually <Metric>s. */
  facts?: React.ReactNode;
  /** Buttons, primary first, disruptive last. Leave `size` off: the header sets it. */
  actions?: React.ReactNode;
  /** Right-hand column: hero figures, gauges, QR block. */
  aside?: React.ReactNode;
  /**
   * The right-hand column never makes the header taller than its left side: it takes this fixed width
   * (`w-[388px]`), stretches to the left side's height, and its content fills it (`absolute inset-0`), so a long
   * aside scrolls inside (Updates & admins' What's new).
   */
  asideFit?: string;
  /** Split the header into equal columns on wide screens and stack them on narrow screens. */
  equalColumns?: boolean;
  /** No card: the header sits on the page, divided from what follows by a bottom rule. */
  flat?: boolean;
};

function isIcon(icon: unknown): icon is LucideIcon {
  // lucide icons are forwardRef objects or functions; React elements have $$typeof element.
  return typeof icon === "function" || (typeof icon === "object" && icon !== null && "render" in icon);
}

function PageHeader({ title, icon, status, facts, actions, aside, asideFit, equalColumns = false, flat = false, className, ...props }: PageHeaderProps) {
  const Icon = isIcon(icon) ? icon : null;
  return (
    <ButtonSizeContext value={HERO_BUTTON_SIZE}>
      <div
        data-slot="page-header"
        className={cn(flat ? "mb-7 border-b" : "rounded-(--hero-radius) border border-border/60 bg-card/40 shadow-xs/5", className)}
        {...props}
      >
        <div className={cn("items-start gap-7", equalColumns && aside ? "grid lg:grid-cols-2" : "flex", flat ? "pt-6 pb-10" : "px-6 py-[22px]")}>
          <div className="flex min-w-0 flex-1 items-start gap-4">
            {Icon ? <IconTile icon={Icon} size="xl" /> : (icon as React.ReactNode)}
            <div className="flex min-w-0 flex-1 flex-col gap-3">
              <div>
                <h2 className="truncate font-semibold text-[28px] leading-tight tracking-tight">{title}</h2>
                {status && <div className="mt-2 flex flex-wrap items-center gap-3 text-muted-foreground text-xs">{status}</div>}
              </div>
              {facts && <div className="flex flex-wrap gap-x-10 gap-y-3">{facts}</div>}
              {actions && (
                <div data-slot="hero-actions" className={cn("flex flex-wrap items-center gap-2", flat && "mt-3")}>
                  {actions}
                </div>
              )}
            </div>
          </div>
          {aside &&
            (asideFit ? (
              <div className={cn("relative shrink-0 self-stretch", asideFit)}>
                <div className="absolute inset-0">{aside}</div>
              </div>
            ) : (
              <div className={equalColumns ? "min-w-0" : "flex shrink-0 items-center gap-7"}>{aside}</div>
            ))}
        </div>
      </div>
    </ButtonSizeContext>
  );
}

/** Label over value, as in the header facts and metric rows. Missing values show "-". */
function Metric({
  label,
  value,
  mono = false,
  className,
}: {
  label: React.ReactNode;
  value: React.ReactNode;
  mono?: boolean;
  className?: string;
}) {
  const missing = value === null || value === undefined || value === "";
  return (
    <div className={cn("min-w-0", className)}>
      <div className="text-muted-foreground text-xs">{label}</div>
      <div className={cn("truncate font-medium text-base tabular-nums", mono && "font-mono text-sm")}>
        {missing ? "-" : value}
      </div>
    </div>
  );
}

const TILE = {
  sm: "size-6 rounded-[7px] [&_svg]:size-3.5",
  md: "size-8 rounded-[9px] [&_svg]:size-4",
  lg: "size-11 rounded-xl [&_svg]:size-[22px]",
  xl: "size-16 rounded-(--hero-radius) [&_svg]:size-[30px]",
} as const;

/** A neutral square with an inset border and a muted icon. */
function IconTile({ icon: Icon, size = "md", className }: { icon: LucideIcon; size?: keyof typeof TILE; className?: string }) {
  return (
    <div
      aria-hidden
      className={cn(
        "grid shrink-0 place-items-center bg-muted text-muted-foreground shadow-[inset_0_0_0_1px_var(--color-border)]",
        TILE[size],
        className,
      )}
    >
      <Icon />
    </div>
  );
}

export { IconTile, Metric, PageHeader };

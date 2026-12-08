import { ArrowLeft, ArrowRight, Compass, X } from "lucide-react";
import { createContext, type ReactNode, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { navigate, pathFor, useLocation } from "~/app/router";
import { useQuery } from "~/app/useCommand";
import { Button } from "~/components/ui/button";
import { popoverSurface } from "~/components/ui/popover";
import { cn } from "~/lib/utils";
import type { NetworkSummary } from "../../../../core/model";
import { HelpHost } from "./HelpPanel";
import { useHelp } from "./guidance";
import { type TourMode, type TourProgress, type TourStep, readTour, saveTour, tourSteps } from "./tourState";

const TourActions = createContext<{ label: string; start: () => void } | null>(null);

export function useTourAction() {
  return useContext(TourActions);
}

export function TourHost({ children, mode, automaticInvite }: { children: ReactNode; mode: TourMode; automaticInvite: boolean }) {
  const help = useHelp();
  const location = useLocation();
  const networks = useQuery<NetworkSummary[]>("network.list");
  const [progress, setProgress] = useState(() => readTour(mode));
  const [step, setStep] = useState<TourStep | null>(null);
  const [resumeNotice, setResumeNotice] = useState(false);
  const origin = useRef<string | null>(null);

  const update = (next: TourProgress) => {
    saveTour(mode, next);
    setProgress(next);
  };

  const go = (next: TourStep) => {
    const path = pathFor(next);
    origin.current = path === location.path ? null : location.path;
    update({ status: "paused", step: next });
    setStep(next);
    navigate(path);
  };

  const finish = (status: "skipped" | "complete") => {
    setResumeNotice(false);
    setStep(null);
    update({ status });
    document.querySelector<HTMLElement>("[data-help-trigger]")?.focus({ preventScroll: true });
  };

  const start = () => {
    help.setOpen(false);
    setResumeNotice(false);
    go(progress?.status === "paused" ? progress.step : "overview");
  };

  // Manual navigation or Help pauses at the last step. Tour-driven navigation can finish mounting first.
  useEffect(() => {
    if (!step) return;
    if (help.open) {
      setStep(null);
      setResumeNotice(true);
    } else if (location.path === pathFor(step)) {
      origin.current = null;
    } else if (location.path !== origin.current) {
      setStep(null);
    }
  }, [help.open, location.path, step]);

  const tour = { label: progress?.status === "paused" ? "Resume tour" : "Take the tour", start };
  const invite = automaticInvite && !step && progress?.status === "new" && location.path === "/overview" && networks.data?.some((network) => network.selected);
  const index = step ? tourSteps.findIndex(({ id }) => id === step) : -1;
  const current = tourSteps[index];

  return (
    <TourActions value={tour}>
      {children}
      <HelpHost tour={tour} />
      {!help.open && invite && (
        <TourCard key="welcome" title="Take a quick tour" text="In about 90 seconds, learn to trace a device, read internet usage, and spot weak Wi-Fi."
          target="[data-tour-status]" waitForTarget onEscape={() => finish("skipped")}>
          <Button size="sm" variant="ghost-muted" onClick={() => finish("skipped")}>Skip for now</Button>
          <Button size="sm" onClick={start}>Start tour<ArrowRight /></Button>
        </TourCard>
      )}
      {!help.open && current && location.path === pathFor(current.id) && (
        <TourCard key={current.id} title={current.title} text={current.text} target={current.target} progress={`${index + 1} of ${tourSteps.length}`}
          onEscape={() => { setStep(null); setResumeNotice(true); }}>
          <Button size="sm" variant="ghost-muted" className="me-auto" onClick={() => finish("skipped")}>Skip tour</Button>
          {index > 0 && <Button size="sm" variant="outline" onClick={() => go(tourSteps[index - 1]!.id)}><ArrowLeft />Back</Button>}
          {index < tourSteps.length - 1
            ? <Button size="sm" onClick={() => go(tourSteps[index + 1]!.id)}>Next<ArrowRight /></Button>
            : <Button size="sm" onClick={() => finish("complete")}>Finish</Button>}
        </TourCard>
      )}
      {!help.open && !step && resumeNotice && (
        <TourCard key="paused" title="Tour paused" text="Continue where you left off, or find the tour again in Help."
          onEscape={() => setResumeNotice(false)}>
          <Button size="sm" variant="ghost-muted" onClick={() => setResumeNotice(false)}>Later</Button>
          <Button size="sm" onClick={start}>Resume tour<ArrowRight /></Button>
        </TourCard>
      )}
    </TourActions>
  );
}

type Position = { left: number; top: number };

function TourCard({ title, text, target, progress, waitForTarget = false, onEscape, children }: {
  title: string;
  text: string;
  target?: string;
  progress?: string;
  waitForTarget?: boolean;
  onEscape: () => void;
  children: ReactNode;
}) {
  const card = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [ready, setReady] = useState(!target);
  const [covered, setCovered] = useState(false);
  const [position, setPosition] = useState<Position | null>(null);

  useLayoutEffect(() => {
    const blocker = () => setCovered(Boolean(document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]')));
    blocker();
    const observer = new MutationObserver(blocker);
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["role", "hidden", "data-open", "data-closed"] });
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (!target || covered) return;
    let highlighted: HTMLElement | null = null;
    let resize: ResizeObserver | undefined;
    const openedAt = Date.now();
    const place = () => {
      const found = highlighted;
      const panel = card.current;
      if (!panel || !found?.isConnected) { setPosition(null); return; }
      const box = found.getBoundingClientRect();
      const availableTop = 55;
      const margin = 12;
      const width = panel.offsetWidth;
      const height = panel.offsetHeight;
      const narrow = window.innerWidth < 960;
      if (narrow || box.bottom < availableTop || box.top > window.innerHeight) { setPosition(null); return; }
      if (box.bottom + height + margin * 2 > window.innerHeight && box.top - margin - height < availableTop) {
        setPosition(null);
        return;
      }
      const top = box.bottom + height + margin * 2 <= window.innerHeight ? box.bottom + margin : box.top - margin - height;
      const left = Math.max(margin, Math.min(box.left, window.innerWidth - width - margin));
      setPosition((previous) => previous?.top === top && previous.left === left ? previous : { left, top });
    };
    const clear = () => {
      highlighted?.removeAttribute("data-tour-highlight");
      resize?.disconnect();
      resize = undefined;
      highlighted = null;
    };
    const seek = () => {
      if (highlighted?.isConnected) return;
      clear();
      const page = document.querySelector<HTMLElement>("[data-page-content][aria-busy='false']");
      const found = target.split(", ").map((selector) => page?.querySelector<HTMLElement>(selector)).find((element) => {
        if (!element?.getClientRects().length) return false;
        const viewport = element.closest("[data-map-viewport]")?.getBoundingClientRect();
        if (!viewport) return true;
        const box = element.getBoundingClientRect();
        return box.left >= viewport.left && box.right <= viewport.right && box.top >= viewport.top && box.bottom <= viewport.bottom;
      });
      if (!found) {
        if (!waitForTarget && Date.now() - openedAt >= 1400) setReady(true);
        setPosition(null);
        return;
      }
      const scroll = found.closest<HTMLElement>("[data-page-scroll]");
      const box = found.getBoundingClientRect();
      if (scroll && (box.top < 50 || box.bottom > window.innerHeight - 110)) {
        scroll.scrollTop += box.top - scroll.getBoundingClientRect().top - 20;
      }
      highlighted = found;
      found.setAttribute("data-tour-highlight", "");
      setReady(true);
      resize = new ResizeObserver(place);
      resize.observe(found);
      if (card.current) resize.observe(card.current);
      place();
    };
    const frame = window.requestAnimationFrame(() => { seek(); place(); });
    const timer = window.setInterval(seek, 100);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearInterval(timer);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      clear();
    };
  }, [target, ready, covered, waitForTarget]);

  // Automatic offers do not pull focus from what the user is doing.
  useLayoutEffect(() => {
    if (ready && !covered && progress) heading.current?.focus({ preventScroll: true });
  }, [ready, covered, progress]);

  if (!ready || covered) return null;
  return createPortal(
    <section aria-labelledby="tour-step-title" data-tour-card
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        onEscape();
      }}
      style={position ?? undefined}
      ref={card}
      className={cn(popoverSurface, "no-drag fixed z-[39] w-[min(23rem,calc(100vw-24px))] p-4 text-sm shadow-xl motion-safe:animate-help-in", !position && "end-3 bottom-4")}
    >
      <div className="flex items-start gap-3">
        <div className="grid size-8 shrink-0 place-items-center rounded-lg border border-border/60 bg-muted text-muted-foreground"><Compass className="size-4" aria-hidden /></div>
        <div className="min-w-0 flex-1">
          {progress && <p className="text-xs text-muted-foreground">Step {progress}</p>}
          <h2 id="tour-step-title" ref={heading} tabIndex={-1} className="font-semibold text-base outline-none">{title}</h2>
        </div>
        <Button type="button" variant="ghost-muted" size="icon-xs" aria-label="Close tour" onClick={onEscape}><X /></Button>
      </div>
      <p className="mt-3 text-muted-foreground leading-relaxed">{text}</p>
      <div className="mt-4 flex flex-wrap justify-end gap-2">{children}</div>
    </section>,
    document.body,
  );
}

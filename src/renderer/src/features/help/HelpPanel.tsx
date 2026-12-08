import { ChevronDown, ChevronLeft, CircleHelp, List, Maximize2, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { useLocation } from "~/app/router";
import { Button } from "~/components/ui/button";
import { Dialog, DialogTrigger, FullscreenDialog, HelpDialog } from "~/components/ui/dialog";
import { popoverSurface } from "~/components/ui/popover";
import { cn } from "~/lib/utils";

import { type Article, type ArticleId, articleFor, articleIdFor, articles } from "./articles";
import { useHelp } from "./guidance";
import type { SectionGuide } from "./sectionGuides";

const HELP_ID = "contextual-help";
const narrowWindow = window.matchMedia("(max-width: 959px)");
const subscribeWidth = (listener: () => void) => {
  narrowWindow.addEventListener("change", listener);
  return () => narrowWindow.removeEventListener("change", listener);
};
const isNarrow = () => narrowWindow.matches;

function revealSection(scrollPane: HTMLDivElement, section: string, focus = false) {
  const target = scrollPane.querySelector<HTMLElement>(`#help-${CSS.escape(section)}`);
  if (!target) return;
  const inset = parseFloat(getComputedStyle(scrollPane).paddingTop);
  scrollPane.scrollTop += target.getBoundingClientRect().top - scrollPane.getBoundingClientRect().top - inset;
  if (focus) target.focus({ preventScroll: true });
}

function useHelpTopic(access?: ArticleId) {
  const { route, params, path } = useLocation();
  const id = access ?? articleIdFor(route.id, params);
  return { id, section: !access && id === route.id ? params.section : undefined, path: access ?? path, label: articleFor(id).topic };
}

function focusLauncher() {
  document.querySelector<HTMLElement>("[data-help-trigger]")?.focus({ preventScroll: true });
}

export function HelpButton({ access, className }: { access?: ArticleId; className?: string }) {
  const { open, setOpen } = useHelp();
  const { label } = useHelpTopic(access);
  return (
    <Button
      data-help-trigger
      type="button"
      variant="ghost-muted"
      size="icon-sm"
      className={cn("no-drag", className)}
      aria-label={`Help for ${label}`}
      title={`Help for ${label}`}
      aria-expanded={open}
      aria-controls={open ? HELP_ID : undefined}
      onClick={() => setOpen(!open)}
    >
      <CircleHelp />
    </Button>
  );
}

export function HelpHost({ access, tour }: { access?: ArticleId; tour?: { label: string; start: () => void } }) {
  const { open, setOpen } = useHelp();
  const topic = useHelpTopic(access);
  if (!open) return null;
  return <HelpPanel topic={topic} access={Boolean(access)} tour={tour} close={() => setOpen(false)} />;
}

function HelpPanel({ topic, access, tour, close }: {
  topic: ReturnType<typeof useHelpTopic>;
  access: boolean;
  tour?: { label: string; start: () => void };
  close: () => void;
}) {
  const narrow = useSyncExternalStore(subscribeWidth, isNarrow);
  const heading = useRef<HTMLHeadingElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const contents = useRef<HTMLDetailsElement>(null);
  const [view, setView] = useState<{ path: string; article: ArticleId | "index" }>({ path: topic.path, article: topic.id });
  const currentId = view.path === topic.path ? view.article : topic.id;
  const article = currentId === "index" ? null : articleFor(currentId);
  const moveFocus = useRef(false);

  useLayoutEffect(() => {
    if (contents.current) contents.current.open = false;
    if (body.current) {
      body.current.scrollTop = 0;
      if (topic.section && currentId === topic.id) revealSection(body.current, topic.section);
    }
    if (moveFocus.current) {
      moveFocus.current = false;
      heading.current?.focus({ preventScroll: true });
    }
  }, [currentId, topic.id, topic.path, topic.section, narrow]);

  useLayoutEffect(() => {
    if (!narrow) heading.current?.focus({ preventScroll: true });
  }, [narrow]);

  const dismiss = () => {
    close();
    if (!narrow) focusLauncher();
  };

  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const toc = contents.current;
      if (toc?.open && toc.contains(document.activeElement)) {
        event.preventDefault();
        event.stopPropagation();
        toc.open = false;
        toc.querySelector("summary")?.focus({ preventScroll: true });
        return;
      }
      if (narrow || document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]')) return;
      event.preventDefault();
      event.stopPropagation();
      close();
      focusLauncher();
    };
    window.addEventListener("keydown", escape, true);
    const revealFocus = (event: FocusEvent) => {
      const target = event.target;
      const panel = document.getElementById(HELP_ID);
      if (!(target instanceof HTMLElement) || !panel || !target.matches(":focus-visible") || !target.closest("[data-page-content]") || panel.contains(target)) return;
      const focus = target.getBoundingClientRect();
      const overlay = panel.getBoundingClientRect();
      if (focus.left < overlay.right && focus.right > overlay.left && focus.top < overlay.bottom && focus.bottom > overlay.top) close();
    };
    if (!narrow) document.addEventListener("focusin", revealFocus);
    return () => {
      window.removeEventListener("keydown", escape, true);
      document.removeEventListener("focusin", revealFocus);
    };
  }, [close, narrow]);

  const show = (id: ArticleId | "index") => {
    if (id === currentId) return;
    moveFocus.current = true;
    setView({ path: topic.path, article: id });
  };

  const content = (
    <>
      <header className="flex shrink-0 items-start gap-3 border-b border-border/60 px-5 py-4">
        <div className="grid size-9 shrink-0 place-items-center rounded-lg border border-border/60 bg-muted text-muted-foreground">
          <CircleHelp aria-hidden className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-xs text-muted-foreground">{article?.topic ?? "Help"}</p>
          <h2 ref={heading} id="contextual-help-title" tabIndex={-1} className="font-semibold text-base leading-snug outline-none">
            {article?.title ?? "All topics"}
          </h2>
        </div>
        <Button type="button" variant="ghost-muted" size="icon-sm" aria-label="Close help" title="Close help" onClick={dismiss}><X /></Button>
      </header>
      {article && article.sections.length > 1 && (
        <details ref={contents} data-help-contents className="group shrink-0 border-b border-border/60 bg-muted/20">
          <summary className="flex cursor-pointer list-none items-center gap-2 px-5 py-2.5 text-xs font-medium outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
            <List aria-hidden className="size-3.5 text-muted-foreground" />
            On this screen
            <ChevronDown aria-hidden className="ms-auto size-3.5 text-muted-foreground group-open:rotate-180" />
          </summary>
          <nav aria-label="Sections in this article" className="grid max-h-[min(32vh,16rem)] gap-0.5 overflow-y-auto overscroll-contain px-3 pb-2">
            {article.sections.map(({ id, title }) => (
              <Button key={id} type="button" size="sm" variant="ghost-muted" className="h-auto min-h-7 justify-start whitespace-normal text-start" onClick={() => {
                if (contents.current) contents.current.open = false;
                if (body.current) revealSection(body.current, id, true);
              }}>{title}</Button>
            ))}
          </nav>
        </details>
      )}
      <div ref={body} data-help-scroll className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5">
        {article ? (
          <article className="space-y-5 text-sm">
            <p className="text-muted-foreground leading-relaxed">{article.intro}</p>
            {article.image && <ArticleImage image={article.image} />}
            {article.sections.map((section) => <ArticleSection key={section.id} section={section} />)}
            {!!article.related?.length && (
              <div className="flex flex-wrap gap-2 border-t border-border/60 pt-4">
                {article.related.map((id) => (
                  <Button key={id} type="button" size="sm" variant="outline" onClick={() => show(id)}>{articleFor(id).topic}</Button>
                ))}
              </div>
            )}
          </article>
        ) : (
          <nav aria-label="Help topics" className="grid gap-1">
            {(Object.keys(articles) as ArticleId[]).filter((id) => !access || ["sign-in", "verify-code", "no-networks", "getting-started"].includes(id)).map((id) => (
              <Button key={id} type="button" variant="ghost-muted" className="justify-start" onClick={() => show(id)}>{articleFor(id).topic}</Button>
            ))}
          </nav>
        )}
      </div>
      <footer className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border/60 px-5 py-3">
        <div className="flex flex-wrap gap-1">
          {currentId !== topic.id && <Button type="button" variant="ghost-muted" onClick={() => show(topic.id)}><ChevronLeft />This screen</Button>}
          {currentId !== "index" && <Button type="button" variant="ghost-muted" onClick={() => show("index")}>All topics</Button>}
        </div>
        {tour && <Button type="button" variant="outline" onClick={tour.start}>{tour.label}</Button>}
      </footer>
    </>
  );

  return narrow ? (
    <Dialog open onOpenChange={(next) => { if (!next) close(); }}>
      <HelpDialog
        id={HELP_ID}
        aria-labelledby="contextual-help-title"
        initialFocus={heading}
        finalFocus={() => document.querySelector<HTMLElement>("[data-help-trigger]")}
      >
        {content}
      </HelpDialog>
    </Dialog>
  ) : (
    <aside
      id={HELP_ID}
      aria-labelledby="contextual-help-title"
      data-help-panel
      className={cn(popoverSurface, "no-drag fixed inset-e-3 top-[calc(var(--titlebar-height)+8px)] bottom-3 z-40 flex w-[420px] flex-col overflow-hidden shadow-xl motion-safe:animate-help-in")}
    >
      {content}
    </aside>
  );
}

function ArticleSection({ section }: { section: SectionGuide }) {
  return (
    <section aria-labelledby={`help-${section.id}`} className="space-y-3 border-t border-border/60 pt-4">
      <h3 id={`help-${section.id}`} tabIndex={-1} className="rounded text-base font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
        {section.title}
      </h3>
      <dl className="space-y-3 text-sm leading-relaxed">
        <div>
          <dt className="font-medium">What it shows</dt>
          <dd className="text-muted-foreground">{section.shows}</dd>
        </div>
        <div>
          <dt className="font-medium">What to expect</dt>
          <dd className="text-muted-foreground">{section.expected}</dd>
        </div>
        <div>
          <dt className="font-medium">What to investigate</dt>
          <dd className="text-muted-foreground">{section.investigate}</dd>
        </div>
        <div>
          <dt className="font-medium">How to use it</dt>
          <dd className="text-muted-foreground">{section.use}</dd>
        </div>
      </dl>
    </section>
  );
}

function ArticleImage({ image }: { image: NonNullable<Article["image"]> }) {
  return (
    <figure className="space-y-2">
      <Dialog>
        <DialogTrigger
          aria-label="Enlarge screenshot"
          title="Enlarge screenshot"
          render={<Button variant="ghost" className="group relative h-auto w-full overflow-hidden rounded-lg border border-border/60 p-0" />}
        >
          <img src={image.src} alt={image.alt} className="block h-auto w-full" />
          <span className="absolute end-2 top-2 rounded bg-background/90 p-1.5 text-foreground"><Maximize2 aria-hidden /></span>
        </DialogTrigger>
        <FullscreenDialog title="Help screenshot" showCloseButton>
          <img src={image.src} alt={image.alt} className="min-h-0 flex-1 object-contain" />
          <p className="text-center text-sm text-muted-foreground">{image.caption}</p>
        </FullscreenDialog>
      </Dialog>
      <figcaption className="text-xs text-muted-foreground leading-relaxed">{image.caption}</figcaption>
    </figure>
  );
}

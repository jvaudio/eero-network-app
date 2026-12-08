/**
 * The app identity, version and update status, followed by platform details.
 * Only builds with a release feed expose update controls. The sidebar holds
 * eero support details and access to the request log.
 */
import { Atom, Check, CodeXml, Copy, Download, FileText, IdCard, LifeBuoy, Monitor, RefreshCw, RotateCw, ScrollText } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { useCommand, useQuery } from "~/app/useCommand";
import { useWrite } from "~/app/useWrite";
import { Row, WriteSwitch } from "~/features/advanced/SettingsGroups";
import { AppIcon } from "~/components/mesh/AppIcon";
import { Button } from "~/components/ui/button";
import { PageHeader } from "~/components/ui/hero";
import { Meter } from "~/components/ui/meter";
import { Status, type StatusTone } from "~/components/ui/status";
import { copyText } from "~/lib/clipboard";
import { cn } from "~/lib/utils";
import { formatPercent, formatRelative } from "../../../../core/format";
import type { Account, AppInfo, AppSettings, InstallKind, UpdateStatus } from "../../../../core/model";

import { FORK_URL, RELEASES_URL, releaseUrl } from "../../../../shared/release";

const EERO_SUPPORT_URL = "https://support.eero.com/hc/en-us";

const OS_NAME: Record<AppInfo["os"], string> = { darwin: "macOS", win32: "Windows", linux: "Linux" };

/** Why this copy does not update itself, for install kinds that report `unsupported`. */
function unsupportedLine(install: InstallKind): string {
  if (install === "deb" || install === "rpm") return "Installed with a package manager. Update with apt or dnf.";
  if (install === "portable") return "Portable copy. Download new versions from the release page.";
  return install === "dev" ? "Development build. Updates are off." : "Updates are unavailable in this build.";
}

/** The status dot and words for an update state. */
export function updateStatusLine(u: UpdateStatus, install: InstallKind, now: number): { tone: StatusTone; label: string } {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const checked = u.checkedAt ? `checked ${formatRelative(u.checkedAt, now, tz)}` : null;
  switch (u.state) {
    case "idle":
      return checked ? { tone: "success", label: `Up to date · ${checked}` } : { tone: "muted", label: "Not checked yet" };
    case "off":
      return { tone: "muted", label: checked ? `Auto-check is off · ${checked}` : "Auto-check is off" };
    case "checking":
      return { tone: "muted", label: "Checking for updates" };
    case "available":
      return { tone: "info", label: `Version ${u.version ?? "-"} is available` };
    case "downloading":
      return { tone: "info", label: `Downloading ${u.version ?? "update"} · ${formatPercent((u.progress ?? 0) * 100)}` };
    case "ready":
      return u.error
        ? { tone: "warning", label: u.error }
        : { tone: "info", label: `Version ${u.version ?? "-"} is ready` };
    case "error":
      return { tone: "warning", label: u.error ?? "Update check failed." };
    case "channel-empty":
      return { tone: "muted", label: u.channel === "latest" ? "No stable release published yet" : "No release published for the beta channel yet" };
    case "unsupported":
      return { tone: "muted", label: unsupportedLine(install) };
  }
}

export function SettingsHero({ id }: { id?: string }) {
  const info = useQuery<AppInfo>("app.info", undefined, { poll: true });
  const account = useQuery<Account>("account.get", undefined, { poll: true });
  const check = useCommand<Record<string, never>, UpdateStatus>("app.update.check");
  const install = useCommand("app.update.install");
  const download = useCommand<Record<string, never>, UpdateStatus>("app.update.download");
  const preferences = useQuery<AppSettings>("app.settings.get");
  const write = useWrite<Partial<Pick<AppSettings, "autoCheckUpdates" | "installUpdatesOnQuit" | "updateChannel">>, AppSettings>("app.settings.set", { failure: "Couldn't save update preferences" });
  const showLog = useCommand("app.log.show");

  const app = info.data;
  const update = app?.update;
  const updates = update !== undefined && update.state !== "unsupported";
  const canInstall = update?.canInstall === true;
  const installOnQuit = preferences.data?.installUpdatesOnQuit === true && canInstall;
  const manualReason = app?.install === "deb" || app?.install === "rpm" ? "Managed by your package manager."
    : app?.install === "mac" ? "Install a Developer ID–signed build to turn on Auto-update."
    : app?.install === "appimage" ? "Auto-update requires a writable AppImage and a trusted update signing key."
    : app?.install === "nsis" ? "Install a signed Meshly build to turn on Auto-update."
    : "Portable copies are replaced using a fresh download.";
  const busy = update?.state === "checking" || update?.state === "downloading";
  const line = app && update ? updateStatusLine(update, app.install, Date.now()) : null;
  const error = check.error ?? download.error ?? install.error ?? showLog.error;

  return (
    <PageHeader
      flat
      id={id}
      data-slot="settings-hero"
      className={cn("transition-opacity", info.fading && !app && "opacity-40")}
      icon={<AppIcon className="size-16" />}
      title={<span className="tabular-nums">Meshly {app?.version ?? ""}</span>}
      status={
        line ? (
          <>
            <span role="status"><Status tone={line.tone}>{line.label}</Status></span>
            {error && <span className="text-destructive-foreground">{error.message}</span>}
            {/* Its own line under the update status, in that line's colour but not bold. */}
            <span className={cn("basis-full", line.tone === "muted" ? "text-muted-foreground" : "text-foreground/80")}>
              Meshly is an independent app and is not made by eero or Amazon.
            </span>
          </>
        ) : null
      }
      facts={
        // One format for every line: its icon, then the words ("Electron 45.3.1") or the link, stacked.
        <div className="flex flex-col gap-1.5">
          <InfoLine icon={<Atom />} label="Electron" value={app ? (app.electron ?? "-") : null} />
          <InfoLine icon={<Monitor />} label="Platform" value={app ? `${OS_NAME[app.os]} ${app.arch}` : null} />
          <ExternalLink href={RELEASES_URL} icon={<ScrollText />}>Release notes</ExternalLink>
          <ExternalLink href={FORK_URL} icon={<CodeXml />}>Source and issues</ExternalLink>
        </div>
      }
      actions={updates && (
        <div className="flex w-full max-w-lg flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" disabled={busy || check.running} onClick={() => void check.run({})}>
              <RefreshCw className={cn(update.state === "checking" && "animate-spin motion-reduce:animate-none")} />
              Check for updates
            </Button>
            {update.state === "ready" && (
              <Button variant="outline" disabled={install.running} onClick={() => void install.run({})}>
                <RotateCw />
                Restart to update
              </Button>
            )}
            {update.state === "available" && (canInstall ? (
              <Button variant="outline" disabled={download.running} onClick={() => void download.run({})}>
                <Download />
                Download update
              </Button>
            ) : (
              <Button variant="outline" render={<a href={update.downloadUrl ?? releaseUrl(update.version)} target="_blank" rel="noreferrer" />}>
                <Download />
                Download from GitHub
              </Button>
            ))}
          </div>
          {update.state === "downloading" && <Meter value={(update.progress ?? 0) * 100} label="Update download" className="w-64 max-w-full" />}
          {update.checkedAt && update.state !== "idle" && (
            <p className="text-muted-foreground text-xs">Last successful check {formatRelative(update.checkedAt, Date.now(), Intl.DateTimeFormat().resolvedOptions().timeZone)}</p>
          )}
          {installOnQuit && update.state === "ready" && <p className="text-muted-foreground text-xs">This update will install when you quit Meshly.</p>}
          <div className="divide-y rounded-md border" aria-label="Update preferences">
            <Row title="Auto-check for updates" when="appUpdates" description="Check after launch and about every six hours while Meshly is running." control={
              <WriteSwitch label="Auto-check for updates" on={preferences.data?.autoCheckUpdates} busy={write.running} gate={{ allowed: true, reason: null }} onToggle={(autoCheckUpdates) => void write.run({ autoCheckUpdates })} />
            } />
            <Row title="Auto-update" when="appUpdates" description={canInstall ? "Download verified updates and install them when you quit Meshly." : manualReason} control={
              <WriteSwitch label="Auto-update" on={installOnQuit} busy={write.running} gate={{ allowed: canInstall && Boolean(preferences.data), reason: canInstall ? null : manualReason }} onToggle={(installUpdatesOnQuit) => void write.run({ installUpdatesOnQuit })} />
            } />
            <Row title="Beta updates" when="appUpdates" description="Include prereleases when checking for updates." control={
              <WriteSwitch label="Beta updates" on={preferences.data ? preferences.data.updateChannel === "beta" : undefined} busy={write.running} gate={{ allowed: true, reason: null }} onToggle={(enabled) => void write.run({ updateChannel: enabled ? "beta" : "latest" })} />
            } />
          </div>
        </div>
      )}
      aside={
        // eero details: what belongs to the eero side, not this copy of Meshly, under a title like Signal's Signal spread.
        <div data-slot="eero-details" className="flex w-64 flex-col gap-2">
          <h2 className="font-semibold text-base text-foreground leading-7">eero details</h2>
          <div className="flex flex-col gap-1.5">
            <InfoLine icon={<IdCard />} label="Support ID" value={account.data?.id ?? null} mono copy />
            <ExternalLink href={EERO_SUPPORT_URL} icon={<LifeBuoy />}>
              eero support articles
            </ExternalLink>
            {app && app.backend !== "demo" && (
              <button type="button" className={LINK_CLASS} disabled={showLog.running} onClick={() => void showLog.run({})}>
                <FileText />
                Show eero request log
              </button>
            )}
          </div>
        </div>
      }
    />
  );
}

const LINK_CLASS =
  "flex min-h-5 w-fit items-center gap-1.5 rounded-sm text-foreground/80 text-xs outline-none transition-colors hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 [&_svg]:size-3.5 [&_svg]:text-muted-foreground";

/** A link that main opens in the browser (`setWindowOpenHandler`), never in the app: its icon, then the words. */
function ExternalLink({ href, icon, children }: { href: string; icon: ReactNode; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className={LINK_CLASS}>
      {icon}
      {children}
    </a>
  );
}

/** A detail in the links' format: its icon, then "Label value" in one colour; an optional copy icon after it. */
function InfoLine({ icon, label, value, mono = false, copy = false }: { icon: ReactNode; label: string; value: string | null; mono?: boolean; copy?: boolean }) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(false), 1600);
    return () => clearTimeout(t);
  }, [done]);
  return (
    <div className="flex min-h-5 items-center gap-1.5 text-foreground/80 text-xs [&_svg]:size-3.5 [&_svg]:text-muted-foreground">
      {icon}
      {/* "Electron 45.3.1": label and value in one colour, one space apart. */}
      <span>
        {label} <span className={cn("tabular-nums", mono && "font-mono")}>{value ?? "-"}</span>
      </span>
      {copy && value && (
        <button
          type="button"
          aria-label={`Copy ${label}`}
          title={`Copy ${label}`}
          onClick={() => void copyText(value).then(setDone)}
          className="cursor-pointer rounded-sm p-0.5 outline-none transition-colors hover:[&_svg]:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          {done ? <Check /> : <Copy />}
        </button>
      )}
    </div>
  );
}

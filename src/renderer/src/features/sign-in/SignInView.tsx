/**
 * Sign in (docs/ux/sign-in.md, mockup 18): Welcome, verification code,
 * then straight to the dashboard on the last used (or first) network. Every step
 * talks to the engine through commands; the token never reaches this code.
 *
 * The window stays the main window; the steps sit in a 460px column in the
 * middle, like the mockup's small window.
 */
import {
  ArrowRight,
  AtSign,
  CircleAlert,
  FlaskConical,
  Lock,
  LockOpen,
  Mail,
  Phone,
  Smartphone,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { execute, useCommand, useQuery } from "~/app/useCommand";
import { AppIcon } from "~/components/mesh/AppIcon";
import { AppWordmark } from "~/components/mesh/AppWordmark";
import { Avatar } from "~/components/ui/avatar";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Segmented } from "~/components/ui/segmented";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Status } from "~/components/ui/status";
import { TextLink } from "~/components/ui/text-link";
import { HelpButton, HelpHost } from "~/features/help/HelpPanel";
import type { ArticleId } from "~/features/help/articles";
import { cn } from "~/lib/utils";
import type { ExecuteError } from "../../../../core/errors";
import type { Account, AppInfo, AuthStatus, NetworkSummary } from "../../../../core/model";
import { CodeStep } from "./CodeStep";
import { withErrorCode } from "./errorCode";
import { caretAfterDigits, digitsBefore, formatPhone, phoneDisplay, phoneLogin, phonePlaceholder } from "./phoneFormat";

export type LoginKind = "email" | "phone";

/** What the user typed last, kept for this run so an expired session can prefill it. */
let lastLogin: { kind: LoginKind; country: string; value: string } | null = null;

type Step =
  | { id: "welcome" }
  | { id: "code"; login: string }
  | { id: "no-networks"; error: ExecuteError | null };

type SignInViewProps = {
  /** The session ended while the app was open (not a first launch). */
  expired: boolean;
  /** eero's error code and HTTP status for the expiry, when known (see errorCode.ts). */
  endedCode?: string | null;
  /** Signed in and loaded: show the main window. */
  onDone: () => void;
};

export function SignInView({ expired, endedCode = null, onDone }: SignInViewProps) {
  const [step, setStep] = useState<Step>({ id: "welcome" });
  const [kind, setKind] = useState<LoginKind>(lastLogin?.kind ?? "email");

  /**
   * Opens the last used network (the engine's selection, from `lastNetworkId`)
   * if the account still has it, else the first one, then shows the dashboard.
   * `network.select` resolves before the dashboard mounts, so no network query
   * runs too early. Switching later is the sidebar's network switcher.
   */
  const openNetwork = async () => {
    const list = await execute<NetworkSummary[]>("network.list");
    if (!list.ok) {
      // A build without network.list falls back to the engine's choice.
      if (list.error.code === "unknown_command") return onDone();
      return setStep({ id: "no-networks", error: list.error });
    }
    const network = list.result.find((n) => n.selected) ?? list.result[0];
    if (!network) return setStep({ id: "no-networks", error: null });
    const select = await execute("network.select", { network: network.id });
    if (!select.ok && select.error.code !== "unknown_command") return setStep({ id: "no-networks", error: select.error });
    onDone();
  };

  return (
    <Frame access={step.id === "welcome" ? "sign-in" : step.id === "code" ? "verify-code" : "no-networks"}>
      {step.id === "welcome" && (
        <Welcome
          expired={expired}
          endedCode={endedCode}
          kind={kind}
          onKind={setKind}
          onSent={(login) => setStep({ id: "code", login })}
          onAmazon={openNetwork}
        />
      )}
      {step.id === "code" && (
        <CodeStep
          login={step.login}
          kind={kind}
          onBack={() => setStep({ id: "welcome" })}
          onSwitchKind={() => {
            setKind(kind === "email" ? "phone" : "email");
            setStep({ id: "welcome" });
          }}
          onVerified={openNetwork}
        />
      )}
      {step.id === "no-networks" && <NoNetworks error={step.error} onRetry={() => void openNetwork()} />}
    </Frame>
  );
}

/**
 * Signed in, but there is no network to open: the account has none, or the
 * list could not be loaded (then the error and Retry show instead).
 */
function NoNetworks({ error, onRetry }: { error: ExecuteError | null; onRetry: () => void }) {
  const account = useQuery<Account>("account.get");
  const logout = useCommand("auth.logout");
  const name = account.data?.name ?? null;
  const contact = account.data?.email?.value ?? account.data?.phone?.value ?? null;

  return (
    <div className="flex flex-1 flex-col">
      <div className="flex items-center gap-3">
        <Avatar name={name} size="md" />
        <div className="min-w-0">
          <div className="truncate font-medium text-[13px]">{name ?? "-"}</div>
          <div className="truncate text-2xs text-muted-foreground">{contact ?? "-"}</div>
        </div>
        <Status tone="success" className="ms-auto">
          Signed in
        </Status>
      </div>

      {error ? (
        <>
          <Title className="mt-[22px]">Couldn't load your networks</Title>
          <ErrorLine log>{errorText(error)}</ErrorLine>
        </>
      ) : (
        <>
          <Title className="mt-[22px]">No networks yet</Title>
          <Lead>This account has no eero networks yet. Set one up in the eero mobile app, then come back.</Lead>
        </>
      )}
      <div className="mt-5 flex gap-2">
        {error && <Button onClick={onRetry}>Retry</Button>}
        <Button variant="outline" disabled={logout.running} onClick={() => void logout.run({})}>
          Sign out
        </Button>
      </div>
      {logout.error && <ErrorLine>{errorText(logout.error)}</ErrorLine>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Shared pieces (also used by CodeStep)

/** The titlebar strip and the centred 460px column. */
function Frame({ children, access }: { children: ReactNode; access: ArticleId }) {
  return (
    <div className="sign-in-backdrop flex h-full flex-col">
      <div className="drag-region flex h-(--titlebar-height) shrink-0 items-center gap-2 ps-[calc(var(--titlebar-inset-left)+1rem)] pe-[calc(var(--titlebar-inset-right)+0.875rem)]">
        <AppIcon className="size-[18px]" />
        <AppWordmark className="text-[13px]" />
        <HelpButton access={access} className="ms-auto" />
      </div>
      <HelpHost access={access} />
      <div className="flex min-h-0 flex-1 justify-center overflow-y-auto">
        <div className="flex min-h-[min(640px,100%)] w-full max-w-[460px] flex-col px-[38px] pt-[34px] pb-[26px]">{children}</div>
      </div>
    </div>
  );
}

export function Title({ children, className }: { children: ReactNode; className?: string }) {
  return <h1 className={cn("font-semibold text-[22px] tracking-tight", className)}>{children}</h1>;
}

export function Lead({ children, className }: { children: ReactNode; className?: string }) {
  return <p className={cn("mt-1.5 text-[13px] text-muted-foreground leading-normal", className)}>{children}</p>;
}

/** A full-width button at the app's default 32px, level with the inputs. While `busy` the label fades and the button is disabled. */
export function BigButton({
  busy,
  disabled,
  children,
  className,
  ...props
}: React.ComponentProps<typeof Button> & { busy?: boolean }) {
  return (
    <Button
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      className={cn("w-full shrink-0", busy && "disabled:opacity-100", className)}
      {...props}
    >
      <span className={cn("inline-flex items-center gap-2 transition-opacity", busy && "opacity-50")}>{children}</span>
    </Button>
  );
}

/** The muted rule and line at the bottom of a step. */
export function FootNote({ icon, children, className }: { icon?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={cn("mt-auto flex shrink-0 items-center gap-2 border-t pt-3.5 text-muted-foreground text-xs [&_svg]:size-3.5 [&_svg]:shrink-0", className)}>
      {icon}
      {children}
    </div>
  );
}

/** A red line under a control; `log` adds the link to the eero request log under it. */
export function ErrorLine({ children, log = false }: { children: ReactNode; log?: boolean }) {
  return (
    <div role="alert" className="mt-2 flex items-start gap-1.5 text-destructive-foreground text-xs">
      <CircleAlert className="mt-px size-3.5 shrink-0" />
      <span className="flex min-w-0 flex-col gap-1">
        <span>{children}</span>
        {log && <RequestLogLink />}
      </span>
    </div>
  );
}

/**
 * "Show request log": opens the folder with eero-requests.jsonl, for a bug
 * report (`app.log.show`). Hidden in demo mode, which never calls eero.
 */
function RequestLogLink() {
  const auth = useQuery<AuthStatus>("auth.status");
  const show = useCommand("app.log.show");
  if (!auth.data || auth.data.backend === "demo") return null;
  return (
    <TextLink disabled={show.running} onClick={() => void show.run({})} className="w-fit disabled:opacity-64">
      Show request log
    </TextLink>
  );
}

/** Words for an error from a sign-in command. */
export function errorText(error: ExecuteError): string {
  if (error.code === "network_error") return "Can't reach eero. Check your internet connection.";
  return withErrorCode(error.message, error);
}

// ---------------------------------------------------------------------------
// 1. Welcome

const COUNTRIES = [
  ["+1", "US +1"],
  ["+44", "UK +44"],
  ["+61", "AU +61"],
  ["+64", "NZ +64"],
  ["+353", "IE +353"],
  ["+49", "DE +49"],
  ["+33", "FR +33"],
  ["+34", "ES +34"],
  ["+39", "IT +39"],
  ["+31", "NL +31"],
  ["+46", "SE +46"],
  ["+52", "MX +52"],
  ["+55", "BR +55"],
  ["+81", "JP +81"],
  ["+91", "IN +91"],
] as const;

const COUNTRY_ITEMS = COUNTRIES.map(([value, label]) => ({ value, label }));

function Welcome({
  expired,
  endedCode,
  kind,
  onKind,
  onSent,
  onAmazon,
}: {
  expired: boolean;
  endedCode: string | null;
  kind: LoginKind;
  onKind: (k: LoginKind) => void;
  onSent: (login: string) => void;
  /** After Amazon sign-in succeeds: select a network and open the dashboard. */
  onAmazon: () => Promise<void>;
}) {
  const auth = useQuery<AuthStatus>("auth.status");
  const info = useQuery<AppInfo>("app.info");
  const start = useCommand<{ login: string }, AuthStatus>("auth.login.start");
  const amazon = useCommand<Record<string, never>, AuthStatus>("auth.login.amazon");
  const [email, setEmail] = useState(lastLogin?.kind === "email" ? lastLogin.value : "");
  const [phone, setPhone] = useState(lastLogin?.kind === "phone" ? lastLogin.value : "");
  const [country, setCountry] = useState(lastLogin?.country ?? "+1");
  const [amazonOpening, setAmazonOpening] = useState(false);
  // Relaunches Meshly with or without --demo (src/main/demo-switch.ts); the CLI and MCP hosts refuse it.
  const demoSwitch = useCommand<{ enabled: boolean }, { demo: boolean; restarting: boolean }>("app.demo.set");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => inputRef.current?.focus(), [kind]);

  const value = kind === "email" ? email.trim() : phone.trim();
  const login = kind === "email" ? value : phoneLogin(country, value);
  const busy = start.running || amazon.running || amazonOpening;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!value || busy) return;
    lastLogin = { kind, country, value };
    const res = await start.run({ login });
    if (res.ok) onSent(kind === "email" ? login : phoneDisplay(country, value));
  };

  /**
   * Regroups the number as it is typed ("555 010 0142", phoneFormat.ts) and
   * keeps the caret after the same digit, so typing or deleting mid-number
   * does not jump to the end.
   */
  const onPhoneChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const el = e.target;
    let raw = el.value;
    let caret = el.selectionStart ?? raw.length;
    // Backspace over a space removes the digit before it; otherwise the regroup puts the space straight back.
    const deleting = (e.nativeEvent as InputEvent).inputType === "deleteContentBackward";
    if (deleting && raw.replace(/\D/g, "") === phone.replace(/\D/g, "")) {
      const before = digitsBefore(raw, caret);
      if (before > 0) {
        const at = caretAfterDigits(raw, before);
        raw = raw.slice(0, at - 1) + raw.slice(at);
        caret = at - 1;
      }
    }
    const next = formatPhone(country, raw);
    const pos = caretAfterDigits(next, digitsBefore(raw, caret));
    setPhone(next);
    requestAnimationFrame(() => el.setSelectionRange(pos, pos));
  };

  const signInAmazon = async () => {
    if (busy) return;
    start.reset();
    const res = await amazon.run({});
    if (!res.ok) return;
    setAmazonOpening(true);
    try {
      await onAmazon();
    } finally {
      setAmazonOpening(false);
    }
  };

  const demo = auth.data?.backend === "demo";
  const storage = auth.data?.storage;

  return (
    <form onSubmit={submit} className="flex flex-1 flex-col" noValidate>
      <AppIcon className="size-16" />
      <Title className="mt-[22px]">Sign in to your eero account</Title>
      <Lead>Manage your eero networks from the desktop. We'll send you a one-time code, no password needed.</Lead>
      {expired && (
        <div className="mt-3 flex items-center gap-2 rounded-lg border bg-card px-3 py-2 text-xs">
          <CircleAlert className="size-3.5 shrink-0 text-warning-foreground" />
          {endedCode ? `Your session ended. Sign in again. (${endedCode})` : "Your session ended. Sign in again."}
        </div>
      )}

      <Segmented
        aria-label="Sign in with"
        className="mt-[22px] self-start"
        value={kind}
        onValueChange={(k) => {
          onKind(k);
          start.reset();
        }}
        options={[
          { value: "email", label: "Email", icon: Mail },
          { value: "phone", label: "Phone", icon: Smartphone },
        ]}
      />

      <label htmlFor="sign-in-login" className="mt-3.5 mb-1.5 text-muted-foreground text-xs">
        {kind === "email" ? "Email address" : "Mobile number"}
      </label>
      {kind === "email" ? (
        <Input
          ref={inputRef}
          id="sign-in-login"
          icon={<AtSign />}
          type="email"
          autoComplete="email"
          placeholder="name@example.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          aria-invalid={start.error ? true : undefined}
        />
      ) : (
        <div className="flex gap-2">
          <Select items={COUNTRY_ITEMS} value={country} onValueChange={(v) => {
              if (v === null) return;
              setCountry(v);
              setPhone((p) => formatPhone(v, p));
            }}
          >
            <SelectTrigger aria-label="Country code" className="w-28 shrink-0 tabular-nums">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup align="start" className="max-h-72 text-sm tabular-nums">
              {COUNTRY_ITEMS.map((c) => (
                <SelectItem key={c.value} value={c.value}>
                  {c.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Input
            ref={inputRef}
            id="sign-in-login"
            icon={<Phone />}
            type="tel"
            autoComplete="tel-national"
            placeholder={phonePlaceholder(country)}
            value={phone}
            onChange={onPhoneChange}
            aria-invalid={start.error ? true : undefined}
          />
        </div>
      )}

      <BigButton type="submit" className="mt-3.5" busy={start.running} disabled={!value || busy}>
        Send code
        <ArrowRight />
      </BigButton>
      {start.error && <ErrorLine log>{errorText(start.error)}</ErrorLine>}

      <div className="mt-4 flex items-center gap-3 text-muted-foreground text-xs">
        <span className="h-px flex-1 bg-border" />
        or
        <span className="h-px flex-1 bg-border" />
      </div>

      <BigButton
        type="button"
        variant="outline"
        className="mt-3.5"
        busy={amazon.running || amazonOpening}
        disabled={busy}
        onClick={() => void signInAmazon()}
      >
        Sign in with Amazon
      </BigButton>
      {amazon.error && <ErrorLine log>{errorText(amazon.error)}</ErrorLine>}

      <div className="mt-auto pt-6">
        <div className="mb-2.5 flex items-center gap-1.5 text-2xs text-muted-foreground">
          {demo ? (
            <>
              <FlaskConical className="size-3 shrink-0" />
              Demo mode: use any email, then any 6-digit code, or Sign in with Amazon.
            </>
          ) : storage === "keychain" ? (
            <>
              <Lock className="size-3 shrink-0" />
              Session token kept in the system keychain.
            </>
          ) : storage === "memory" ? (
            <>
              <LockOpen className="size-3 shrink-0" />
              No system keychain found. You'll stay signed in only until Meshly closes.
            </>
          ) : null}
        </div>
        <FootNote icon={<FlaskConical />} className="mt-0">
          {demoSwitch.result?.restarting ? (
            <span>Restarting Meshly...</span>
          ) : demoSwitch.error ? (
            <span>
              Start Meshly with <span className="font-mono">--demo</span> to explore sample networks.
            </span>
          ) : (
            <span>
              {demo ? "Exploring sample networks. " : "Just looking? "}
              <TextLink disabled={demoSwitch.running} className="disabled:opacity-64" onClick={() => void demoSwitch.run({ enabled: !demo })}>
                {demo ? "Leave demo mode" : "Try demo mode"}
              </TextLink>
            </span>
          )}
          <span className="ms-auto tabular-nums">{info.data ? `v${info.data.version}` : ""}</span>
        </FootNote>
      </div>
    </form>
  );
}


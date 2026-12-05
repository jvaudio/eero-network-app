import { Timer } from "lucide-react";
import { useId, useState } from "react";
import { useQuery } from "~/app/useCommand";
import { useWrite } from "~/app/useWrite";
import { Button } from "~/components/ui/button";
import { GatedButton, useGate, useNow } from "~/components/ui/page";
import type { TimerState } from "../../../../core/commands/timer";
import type { GuestNetwork } from "../../../../core/model";
import type { TimerTarget } from "../../../../core/timers/service";

const DURATIONS = [
  { minutes: 15, label: "15 minutes" },
  { minutes: 30, label: "30 minutes" },
  { minutes: 60, label: "1 hour" },
  { minutes: 120, label: "2 hours" },
  { minutes: 240, label: "4 hours" },
  { minutes: 480, label: "8 hours" },
  { minutes: 1440, label: "24 hours" },
];

type Props = { networkId: string; target: TimerTarget; canStart: boolean };
const guestTarget = { kind: "guest" } as const;

function remaining(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const remainder = minutes % 60;
  return `${Math.floor(minutes / 60)} hr${remainder ? ` ${remainder} min` : ""}`;
}

export function OverviewGuestTimer({ networkId }: { networkId: string }) {
  const guest = useQuery<GuestNetwork>("guest.get", { networkId }, { poll: true });
  if (!guest.data?.enabled) return null;
  return <TimerControls key={networkId} networkId={networkId} target={guestTarget} canStart />;
}

export function TimerControls({ networkId, target, canStart }: Props) {
  const command = target.kind === "guest" ? "guest.shutoff.schedule" : target.kind === "device" ? "device.pause_for" : "profile.pause_for";
  const gate = useGate(command);
  const timers = useQuery<TimerState[]>("timer.list", { networkId, target }, { poll: true });
  const schedule = useWrite<Record<string, unknown>, TimerState>(command);
  const cancel = useWrite("timer.cancel");
  const controlId = useId();
  const [minutes, setMinutes] = useState(60);
  const latest = timers.data?.at(-1);
  const active = latest?.active ? latest : undefined;
  const guest = target.kind === "guest";

  async function start() {
    const ids = target.kind === "guest" ? {} : { [target.kind]: target.id };
    const response = await schedule.run({ networkId, minutes, ...ids }, {
      confirm: { title: guest ? "Schedule guest Wi-Fi shutoff?" : "Start a timed pause?", confirmLabel: guest ? "Schedule shutoff" : "Pause now" },
    });
    if (response?.ok) await timers.refetch();
  }

  async function stop(timer: TimerState) {
    const response = await cancel.run({ networkId, target, timer: timer.id }, {
      success: guest ? "Guest Wi-Fi timer canceled" : "Automatic resume canceled",
    });
    if (response?.ok) await timers.refetch();
  }

  if (!active && !canStart && latest?.phase !== "unverified" && !timers.error) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-card p-3 text-sm" aria-label={guest ? "Guest Wi-Fi timer" : "Timed pause"}>
      <Timer aria-hidden size={16} className="shrink-0 text-muted-foreground" />
      {active ? (
        <>
          <TimerStatus timer={active} guest={guest} />
          <Button size="sm" variant="outline" disabled={cancel.running} onClick={() => void stop(active)}>
            {guest ? "Keep Wi-Fi on" : "Cancel auto-resume"}
          </Button>
        </>
      ) : canStart ? (
        <>
          <label htmlFor={controlId}>{guest ? "Turn guest Wi-Fi off in" : "Pause for"}</label>
          <select id={controlId} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} className="h-8 rounded-md border bg-background px-2 text-sm">
            {DURATIONS.map((option) => <option key={option.minutes} value={option.minutes}>{option.label}</option>)}
          </select>
          <GatedButton gate={gate} size="sm" variant="outline" disabled={schedule.running || timers.data === undefined} onClick={() => void start()}>
            {guest ? "Schedule shutoff…" : "Pause…"}
          </GatedButton>
        </>
      ) : null}
      {latest?.phase === "unverified" && <span className="basis-full text-xs text-muted-foreground">The last timer could not verify the final state. Check this network before scheduling again.</span>}
      {timers.error && <span className="basis-full text-xs text-muted-foreground">{timers.error.message}</span>}
    </div>
  );
}

function TimerStatus({ timer, guest }: { timer: TimerState; guest: boolean }) {
  const now = useNow(15_000);
  if (timer.phase === "starting") return <span role="status">Verifying pause…</span>;
  if (timer.expiresAt <= now || timer.phase === "finishing") return <span role="status">{guest ? "Guest shutoff pending verification" : "Resume pending verification"}</span>;
  return <span>{guest ? "Guest Wi-Fi turns off in " : "Resumes in "}{remaining(timer.expiresAt - now)}</span>;
}

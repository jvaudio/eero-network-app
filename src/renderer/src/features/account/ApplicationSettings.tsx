/** Preferences for how this copy of Meshly opens and stays running. */
import { useQuery } from "~/app/useCommand";
import { useWrite } from "~/app/useWrite";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Group, Row, WriteSwitch } from "~/features/advanced/SettingsGroups";
import { hue } from "~/lib/chartColors";
import { setTrafficColors, TRAFFIC_COLOR_OPTIONS, type TrafficColors, useTrafficColors } from "~/lib/trafficColors";
import type { AppInfo, AppSettings, StartupStatus } from "../../../../core/model";
import { applicationSummary, startAtLoginDetail } from "./startupCopy";

const ALLOWED = { allowed: true, reason: null };

export function ApplicationSettings({ id }: { id?: string }) {
  const info = useQuery<AppInfo>("app.info", undefined, { poll: true });
  const settings = useQuery<AppSettings>("app.settings.get");
  const startupWrite = useWrite<{ enabled: boolean }, StartupStatus>("app.startup.set", { failure: "Couldn't change start at login" });
  const trayWrite = useWrite<{ runInTray: boolean }, AppSettings>("app.settings.set", { failure: "Couldn't change keep running in the tray" });

  const startup = info.data?.startup ?? undefined;
  const tray = info.data?.tray;
  const inTray = settings.data?.runInTray;
  const noTray = tray === false;
  const trafficColors = useTrafficColors();

  return (
    <Group
      id={id}
      title="Application settings"
      description={applicationSummary(startup?.supported ? startup.enabled : startup ? false : undefined, inTray)}
    >
      <Row
        title="Keep running in the tray"
        description={
          noTray
            ? "This desktop shows no tray icons, so closing the window quits Meshly. On GNOME, add the AppIndicator extension."
            : "Closing the window keeps Meshly running in the system tray (the menu bar on macOS), so desktop alerts keep arriving. Quit from the tray icon."
        }
        control={
          <WriteSwitch
            on={inTray}
            label="Keep running in the tray"
            // With no tray it can only be turned off, never on.
            gate={noTray && inTray !== true ? { allowed: false, reason: "This desktop shows no tray icons" } : ALLOWED}
            busy={trayWrite.running}
            onToggle={(runInTray) =>
              void trayWrite.run(
                { runInTray },
                { success: runInTray ? "Meshly will keep running in the tray" : "Closing the window quits Meshly", undo: { id: "app.settings.set", params: { runInTray: !runInTray } } },
              )
            }
          />
        }
      />
      <Row
        title="Start at login"
        description={startAtLoginDetail(startup?.supported, inTray === true && !noTray)}
        control={
          <WriteSwitch
            on={startup ? startup.supported && startup.enabled : undefined}
            label="Start at login"
            gate={startup && !startup.supported ? { allowed: false, reason: "Only in an installed copy of Meshly" } : ALLOWED}
            busy={startupWrite.running}
            onToggle={(enabled) =>
              void startupWrite.run(
                { enabled },
                { success: enabled ? "Meshly will open at login" : "Meshly won't open at login", undo: { id: "app.startup.set", params: { enabled: !enabled } } },
              )
            }
          />
        }
      />
      <Row
        title="Download and upload colors"
        description="The colors for download and upload in every chart, legend and rate. Saved on this computer."
        control={
          <Select items={TRAFFIC_COLOR_OPTIONS} value={trafficColors} onValueChange={(v) => v && setTrafficColors(v as TrafficColors)}>
            <SelectTrigger size="tool" aria-label="Download and upload colors">
              <SelectValue>{(v: TrafficColors) => <TrafficOption value={v} />}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {TRAFFIC_COLOR_OPTIONS.map((o) => (
                <SelectItem key={o.value} value={o.value}>
                  <TrafficOption value={o.value} />
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
    </Group>
  );
}

/** A colors choice: a dot for download and one for upload, in that choice's hues, then its name. */
function TrafficOption({ value }: { value: TrafficColors }) {
  const o = TRAFFIC_COLOR_OPTIONS.find((x) => x.value === value) ?? TRAFFIC_COLOR_OPTIONS[0];
  return (
    <span className="inline-flex items-center gap-2">
      <span aria-hidden className="inline-flex gap-1">
        <span className="size-2 rounded-full" style={{ backgroundColor: hue(o.download) }} />
        <span className="size-2 rounded-full" style={{ backgroundColor: hue(o.upload) }} />
      </span>
      {o.label}
    </span>
  );
}

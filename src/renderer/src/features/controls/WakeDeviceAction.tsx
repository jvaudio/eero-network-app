import { Zap } from "lucide-react";
import { useState } from "react";
import { useWrite } from "~/app/useWrite";
import { Button } from "~/components/ui/button";
import type { Device } from "../../../../core/model";
import type { WakeResult } from "../../../../core/wake";

/** Render only in persistent client details, where checking the LAN is appropriate. */
export function WakeDeviceAction({ networkId, device }: { networkId: string; device: Device }) {
  const relevant = !device.connected && !device.paused && !device.blocked && !device.privateMac &&
    device.ssid === "main" && (device.lastKnownBand ?? device.band) === "wired";
  return relevant ? <WakeDetails key={`${networkId}:${device.id}`} device={device} networkId={networkId} /> : null;
}

function WakeDetails({ device, networkId }: { device: Device; networkId: string }) {
  const params = { networkId, device: device.id };
  const [sent, setSent] = useState(false);
  const write = useWrite<typeof params, WakeResult>("device.wake", {
    confirm: { title: `Wake ${device.name}?`, confirmLabel: "Send wake request" },
    success: "Wake request sent",
  });
  async function send() {
    const response = await write.run(params);
    if (response?.ok && response.result.status === "sent") setSent(true);
  }

  const detail = write.error?.message;
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <Button size="sm" variant="outline" disabled={write.running || sent} onClick={() => void send()}>
        <Zap /> Wake device…
      </Button>
      {sent ? <span role="status">Wake request sent. Waiting for the device to report online.</span> : detail && <span>{detail}</span>}
    </div>
  );
}

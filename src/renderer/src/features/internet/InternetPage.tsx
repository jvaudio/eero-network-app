/**
 * Internet: is the ISP delivering, what addresses are in use, how speed
 * tests have gone, and how much data crossed the WAN. Layout, data and
 * states: docs/ux/pages/internet.md and docs/mockups/02-internet.html. Every
 * figure comes from a query command; the page only arranges and words it.
 */
import { useEffect } from "react";

import { scrollToSection } from "~/app/router";
import type { PageProps } from "~/app/routes";
import { useQuery } from "~/app/useCommand";
import { TextLink } from "~/components/ui/text-link";
import { useTopBarUpdated } from "~/features/shell/TopBar";
import type { Internet } from "../../../../core/model";

import { Connection } from "./Connection";
import { InternetHero } from "./InternetHero";
import { InternetUsage } from "./InternetUsage";
import { MonitoringSection } from "./MonitoringSection";
import { PlanSheet } from "./PlanSheet";
import { SpeedHistory } from "./SpeedHistory";
import { WanDiagnostics } from "./WanDiagnostics";

/** Sections `#/internet/<section>` scrolls to, with their DOM ids. */
const SECTION_IDS: Readonly<Record<string, string>> = { history: "internet-history" };

export function InternetPage({ params }: PageProps) {
  if (params.section === "wan") return <WanDiagnostics />;
  if (params.section === "monitoring") return <MonitoringSection />;
  return <InternetOverview section={params.section} />;
}

function InternetOverview({ section }: { section?: string }) {
  const internet = useQuery<Internet>("internet.get", undefined, { poll: true });
  useTopBarUpdated(internet.fetchedAt);
  useEffect(() => {
    const id = section ? SECTION_IDS[section] : undefined;
    if (id) scrollToSection(id);
  }, [section]);
  return (
    <>
      <InternetHero />
      {/* 56px between sections, the same as from the hero's rule to the first one (design-system.md). */}
      <div className="flex flex-col gap-14">
        <div className="-mb-8 flex flex-wrap justify-end gap-3">
          <TextLink to="/internet/wan" className="text-xs">WAN diagnostics</TextLink>
          <TextLink to="/internet/monitoring" className="text-xs">View monitoring</TextLink>
        </div>
        <Connection />
        <SpeedHistory id={SECTION_IDS.history} />
        <InternetUsage />
      </div>
      <PlanSheet />
    </>
  );
}


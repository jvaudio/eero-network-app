import type { RouteId } from "~/app/routes";

import networkPath from "./images/network-path.webp";
import signalWeakest from "./images/signal-weakest.webp";
import { type SectionGuide, sectionGuides } from "./sectionGuides";

export type Article = {
  topic: string;
  title: string;
  intro: string;
  sections: readonly SectionGuide[];
  image?: { src: string; alt: string; caption: string };
  related?: ReadonlyArray<ArticleId>;
};

export type ArticleId = Exclude<RouteId, "dev-charts">
  | "site" | "wan" | "monitoring" | "surveys" | "unassigned"
  | "sign-in" | "verify-code" | "no-networks" | "getting-started";

type ArticleIntro = Omit<Article, "sections">;

const topicImages = import.meta.glob<string>("./images/topic-*.webp", { eager: true, query: "?url", import: "default" });

function topicImage(id: string, alt: string): Article["image"] {
  const src = topicImages[`./images/topic-${id}.webp`];
  return src ? { src, alt, caption: "Example from the demo app." } : undefined;
}

function topic(
  name: string,
  title: string,
  intro: string,
  picture: readonly [string, string],
  related?: ReadonlyArray<ArticleId>,
): ArticleIntro {
  return { topic: name, title, intro, image: topicImage(...picture), related };
}

export const articles: Record<ArticleId, ArticleIntro> = {
  network: {
    topic: "Network",
    title: "Trace a device to its eero",
    intro: "The map shows which devices connect to each eero and how traffic reaches the gateway.",
    image: {
      src: networkPath,
      alt: "The highlighted path runs from Flaky Plug through Garage and Office to Living Room, the gateway.",
      caption: "Demo network. A pinned client path stays bright while other links dim.",
    },
    related: ["signal", "devices", "eeros"],
  },
  signal: {
    topic: "Signal",
    title: "Find a weak Wi-Fi connection",
    intro: "Use Signal to see which clients have weak Wi-Fi, which eeros they use, and where coverage may need attention.",
    image: {
      src: signalWeakest,
      alt: "Weakest connections shows Flaky Plug on the Garage eero at −88 dBm with one signal bar, and HP LaserJet on Office at −73 dBm with two bars.",
      caption: "Demo network. Each row pairs the serving eero and band with a dBm reading and signal bars.",
    },
    related: ["surveys", "network", "troubleshooting"],
  },
  overview: topic("Overview", "Check your network at a glance",
    "Overview summarizes the selected network, its health, and recent usage.",
    ["overview", "Overview shows network status and the latest download and upload speed."], ["network", "internet"]),
  internet: topic("Internet", "Read internet speed and usage",
    "Use Internet to compare speed tests, check the connection, and see how much data your network uses.",
    ["internet", "The Internet page shows hourly and daily usage charts side by side."], ["wan", "monitoring", "signal"]),
  wan: topic("WAN diagnostics", "Investigate an internet interruption",
    "Compare the gateway's reports with observations from this computer around the time of the problem.",
    ["wan", "WAN diagnostics shows the latest sample, reachability readings by target, and gateway speed."], ["internet", "monitoring"]),
  monitoring: topic("Monitoring", "Review the network's local monitoring history",
    "Check when samples were collected, what the app observed, and how local monitoring is configured.",
    ["monitoring", "Monitoring shows weekly health, billing allowance, and observed outage evidence."], ["internet", "wan"]),
  surveys: topic("Floor-plan surveys", "Compare Wi-Fi coverage in the same places",
    "Record measurements before and after a placement change to see what improved and where problems remain.",
    ["surveys", "The survey workspace shows a sample floor plan with a point marked at the office desk."], ["signal", "network"]),
  eeros: topic("eeros", "Inspect your mesh hardware",
    "See the gateway and satellite eeros, their connections, and where clients are attached.",
    ["eeros", "The eeros page shows Data usage by eero and Devices by band."], ["eero", "network", "signal"]),
  eero: topic("eero details", "Inspect an eero and its connections",
    "The detail page shows a single eero's status, its links, and the devices it serves.",
    ["eero", "The eero detail page lists the hardware model, status, and connection information."], ["eeros", "network"]),
  devices: topic("Devices", "Find a device on the network",
    "Search the device inventory by name or filter it by connection, band, or profile.",
    ["devices", "The Devices page shows its inventory, search field, and filters."], ["device", "network", "profiles"]),
  device: topic("Device details", "Understand a device's connection",
    "This page shows one client's identity, connection, and activity.",
    ["device", "The device detail page identifies the selected client and its connection."], ["devices", "network", "signal"]),
  profiles: topic("Profiles", "See how devices are grouped",
    "Profiles group devices and show their schedules, pauses, and usage.",
    ["profiles", "Profiles shows a profile summary beside a usage chart."], ["profile", "devices"]),
  profile: topic("Profile details", "Review one profile's devices and controls",
    "See the devices, usage, and schedules associated with this profile.",
    ["profile", "A profile detail page shows its status and the sections for its devices and controls."], ["profiles", "devices"]),
  unassigned: topic("Unassigned devices", "Find devices without a profile",
    "Use Unassigned to identify clients outside your profiles and check any scheduled pauses that apply.",
    ["unassigned", "Unassigned lists client devices without a profile."], ["profiles", "devices"]),
  activity: topic("Activity", "Find recent network events",
    "Activity shows the events the app has collected and when they occurred.",
    ["activity", "Activity shows its event summary and Events over time chart."], ["overview", "troubleshooting"]),
  sites: topic("Sites", "Compare your networks",
    "Sites shows the networks your account can access and summarizes health and recent incidents.",
    ["sites", "Sites lists the demo networks with their current statuses."], ["site", "overview"]),
  site: topic("Site details", "Review incidents and alerts for a site",
    "Site details focuses on the selected network's monitoring history and alert rules.",
    ["site", "Site details shows the selected demo site's condition and monitoring sections."], ["sites", "internet"]),
  wifi: topic("Wi-Fi network", "Review your main Wi-Fi settings",
    "This page shows the selected network's Wi-Fi name, security, and sharing options.",
    ["wifi", "The main Wi-Fi settings screen shows controls for the sample network."], ["guest", "advanced"]),
  guest: topic("Guest network", "Review guest access",
    "Guest network shows whether guest access is enabled and which guests are connected.",
    ["guest", "Guest network shows its access and configuration controls."], ["wifi", "devices"]),
  advanced: topic("Advanced networking", "Understand advanced settings",
    "This page groups network services, connection settings, integrations, and eligible eero Plus features.",
    ["advanced", "Advanced networking shows groups of network settings and status."], ["wifi", "ports", "troubleshooting"]),
  ports: topic("Reservations & ports", "Review reserved addresses and forwarded ports",
    "See DHCP reservations and port-forwarding rules for the selected network.",
    ["ports", "Reservations and ports shows the available address and forwarding information."], ["advanced", "devices"]),
  updates: topic("Updates & admins", "Review firmware and network access",
    "This screen shows firmware state and the people with administrative access.",
    ["updates", "Updates and admins shows firmware and administrative information."], ["eeros", "account"]),
  troubleshooting: topic("Troubleshooting", "Find the next diagnostic step",
    "Troubleshooting brings together network health, diagnostic controls, and eero support details.",
    ["troubleshooting", "Troubleshooting shows network diagnostics and available actions."], ["internet", "signal"]),
  settings: topic("Application", "Set up the app on this computer",
    "Application settings cover how the desktop app looks and runs.",
    ["settings", "Application settings show desktop preferences for the app."], ["account", "getting-started"]),
  account: topic("Account", "Review your eero account",
    "Account shows information and controls for the signed-in session.",
    ["account", "Account shows the demo account's profile and available networks."], ["settings", "sites"]),
  "sign-in": {
    topic: "Sign in",
    title: "Get into your network",
    intro: "Use the email address, phone number, or Amazon sign-in associated with your eero account.",
    image: topicImage("sign-in", "The sign-in screen shows email and phone options and a Try demo mode link."),
    related: ["verify-code", "no-networks"],
  },
  "verify-code": {
    topic: "Verify your code",
    title: "Enter your verification code",
    intro: "Check the inbox or phone for the contact method shown on the screen and enter the code in the app.",
    image: topicImage("verify-code", "The verification screen shows where to enter the code and request another one."),
    related: ["sign-in", "no-networks"],
  },
  "no-networks": {
    topic: "Network access",
    title: "Find a network to open",
    intro: "The app needs a network that your signed-in eero account can access.",
    image: topicImage("sign-in", "The sign-in screen has email and phone choices and a Try demo mode link."),
    related: ["sign-in"],
  },
  "getting-started": {
    topic: "Getting started",
    title: "Find your way around",
    intro: "Use Overview for network status, Network to trace a device, and Signal to investigate weak Wi-Fi.",
    image: topicImage("overview", "Overview shows network status and the latest download and upload speed."),
    related: ["network", "signal"],
  },
};

export function articleIdFor(route: RouteId, params: Readonly<Record<string, string>>): ArticleId {
  if (route === "sites" && params.siteId) return "site";
  if (route === "internet" && (params.section === "wan" || params.section === "monitoring")) return params.section;
  if (route === "signal" && params.section === "surveys") return "surveys";
  if (route === "profile" && params.profileId === "unassigned") return "unassigned";
  return route === "dev-charts" ? "getting-started" : route;
}

export function articleFor(id: ArticleId): Article {
  return { ...articles[id], sections: sectionGuides[id] };
}

/** The Application settings section's words (ApplicationSettings.tsx). No `~` imports, so they are unit tested in Node. */

/** Start at login's description: what a login launch does with the tray setting as it is now. */
export function startAtLoginDetail(supported: boolean | undefined, startsInTray: boolean): string {
  if (supported === false) return "Open Meshly when you sign in to this computer. Not available in a development build.";
  if (startsInTray) return "Start Meshly hidden in the tray when you sign in to this computer. Desktop alerts arrive without the window opening.";
  return "Open the Meshly window when you sign in to this computer. Turn on Keep running in the tray to start hidden in the tray instead.";
}

/** Summarizes login and tray preferences. */
export function applicationSummary(startAtLogin: boolean | undefined, inTray: boolean | undefined): string {
  if (startAtLogin === undefined || inTray === undefined) return "How Meshly starts and stops on this computer.";
  const login = startAtLogin ? (inTray ? "Starts in the tray at login" : "Opens at login") : "Opens only when you start it";
  const close = inTray ? "Closing the window keeps it running in the tray." : "Closing the window quits it.";
  return `${login}. ${close}`;
}

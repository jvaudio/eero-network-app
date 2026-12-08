/**
 * Every command area, one line each, kept in alphabetical order. Each area
 * file exports `commands: AnyCommand[]`; the registry flattens them.
 *
 *   export { commands as device } from "./device";
 */

export { commands as account } from "./account";
export { commands as activity } from "./activity";
export { commands as admins } from "./admins";
export { commands as app } from "./app";
export { commands as auth } from "./auth";
export { commands as coverage } from "./coverage";
export { commands as demo } from "./demo";
export { commands as device } from "./device";
export { commands as diagnostics } from "./diagnostics";
export { commands as eero } from "./eero";
export { commands as extendedUsage } from "./extended-usage";
export { commands as guest } from "./guest";
export { commands as integrations } from "./integrations";
export { commands as monitoring } from "./monitoring";
export { commands as internet } from "./internet";
export { commands as network } from "./network";
export { commands as notifications } from "./notifications";
export { commands as ops } from "./ops";
export { commands as plus } from "./plus";
export { commands as profile } from "./profile";
export { commands as recovery } from "./recovery";
export { commands as routing } from "./routing";
export { commands as settings } from "./settings";
export { commands as signal } from "./signal";
export { commands as survey } from "./survey";
export { commands as timer } from "./timer";
export { commands as updates } from "./updates";
export { commands as usage } from "./usage";
export { commands as wake } from "./wake";
export { commands as wan } from "./wan";
export { commands as wanProbe } from "./wanProbe";
export { commands as wifi } from "./wifi";

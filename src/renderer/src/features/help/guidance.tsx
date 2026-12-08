import { createContext, type ReactNode, useContext, useMemo, useState } from "react";

const HelpContext = createContext({ open: false, setOpen: (_open: boolean) => {} });

export function GuidanceProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const help = useMemo(() => ({ open, setOpen }), [open]);
  return <HelpContext value={help}>{children}</HelpContext>;
}

export function useHelp() {
  return useContext(HelpContext);
}

# Network

Open Network below Overview or find it under Places in the command palette.
Tree and Map show the same inventory and paths for the active network. The
Network page uses the account's enumerated inventory, including reported
offline and blocked clients. It keeps the existing eero and device pages
available through the links in the selected node's details.

## Browse and inspect

Tree starts expanded. Tab enters the tree at one item. Use Up and Down to move
through visible items, Right and Left to open and close branches or move along
the path, and Home and End to reach the first or last visible item. Type the
start of a name to jump to it. A branch chevron also toggles its children.

Map places each node to the right of its parent. It starts at a readable scale
that makes room for nearby clients. Use the controls to zoom, fit the whole
map, or center the selected node. Drag the background or scroll to pan.
Map keeps its zoom and position when you switch back from Tree on the same
network. Arrow keys move to a node's parent, children, or siblings.

Hover or focus a node for a preview. Click, tap, or press Enter to pin the same
details. Escape dismisses the preview first. Closing pinned details returns
focus to the node or a nearby visible branch. Selection and collapsed branches
are remembered by network while signed in.

Search for names, eero locations, profiles or known addresses. The client filter
covers connection state, guest clients, Ethernet and each Wi-Fi band. Results
keep their ancestors visible in both views.

## Interpret the data

Upstream paths preserve reported mesh hops. Missing or contradictory links and
cyclic reports are shown in Unresolved links. A client can still have a reported
attachment to an eero in that group. The Offline and unassigned group holds
offline clients whose last-known eero is historical. The connected eero's
location is the eero's configured location. A bridge-mode network still has a
mesh gateway. Its upstream router is shown as unknown.

The page uses the existing network, eero, device, profile and usage command
feeds, with the registry's existing poll intervals and per-network cache.
Previews and pinned details read the loaded snapshot. Usage shows the last
24 hours in separate download and upload values. A reported zero is distinct
from an absent measurement. Failed feeds show their availability independently
and can retain their last successful data.


A pinned device with an eligible offline wired connection can show
**Wake device**. Clicking the action verifies the selected local network and
opens confirmation. A sent request has its own status until inventory reports
the device online. Hover, focus and opening details use the loaded snapshot.

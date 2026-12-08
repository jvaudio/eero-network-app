# Network

Open Network in the sidebar, use **View topology** in Overview, or find it
under Places in the command palette.
Map opens first and fits the organization chart to the available width and
height. The network is at the top, followed by the gateway and its reported
mesh and client connections. Clients appear in compact columns under their
connected eero. Choose **Topology** for an icon-led diagram with curved links
from the network and gateway to satellites and their clients. Each branch
wraps its clients onto short rows as it grows. Large branches show a sample
and can expand at the current zoom in either diagram. Unresolved and offline
nodes branch from the network itself.
Groups collects clients by attachment, and Tree shows the original hierarchy. The
Network page uses the account's enumerated inventory, including reported
offline and blocked clients. It keeps the existing eero and device pages
available through the links in the selected node's details.

## Browse and inspect

Tree starts expanded. Tab enters the tree at one item. Use Up and Down to move
through visible items, Right and Left to open and close branches or move along
the path, and Home and End to reach the first or last visible item. Type the
start of a name to jump to it. A branch chevron also toggles its children.

Map and Topology fill the remaining pane and automatically refit when the
pane is resized. Use the controls to zoom, return to fit, or center the selected
node. Drag or scroll a zoomed diagram to pan. Each diagram keeps its own
manual zoom and position when you switch views on the same network. Up and Down move to a node's
parent or first child. Left and Right move between siblings.

Hover or focus a node for a preview. In Map and Topology, a client highlights its route
back to the gateway and dims the other links. Offline or unresolved routes
stop at their own group. An eero highlights its entire visible branch,
including downstream satellites and their clients. Other cards and links
dim until the preview closes. Click an eero or client, or press Space, to
pin its highlight. Double-click or press Enter to open the details overlay.
The map keeps its full width, zoom and position while details are open.
Closing the overlay keeps the highlight pinned.
Moving away from a preview restores the pinned highlight. Click empty map
space to clear the selection. Escape dismisses the preview first. Closing
details returns focus to the node or a nearby visible branch. Selection and
collapsed branches are remembered by network while signed in.

Search for names, eero locations, profiles or known addresses. The client filter
covers connection state, guest clients, Ethernet and each Wi-Fi band. Results
keep their ancestors visible.

## Replay a client's connection

Pin a client and choose **Connection history** from the diagram toolbar, or open it
from the client's details overlay. Choose the last 24 hours or seven days.
Use the timeline slider or step buttons to inspect individual recorded samples.
The change menu jumps to recent Wi-Fi association changes, disconnects,
reconnections, and collection gaps. The details row shows when the sample was
recorded along with its reported eero, Wi-Fi band, signal, and link rates.

History comes from local monitoring for watched clients. A missing, stale, or
conflicting observation can create a collection gap. A gap, an offline sample,
or an unavailable eero leaves the historical client link undrawn. The colored
link comes from the selected client sample. Gray upstream links show the
current mesh layout. Use **Live map** or Escape to return to the previous
selection and viewport.

## Interpret the data

Upstream paths preserve reported mesh hops. Missing or contradictory links and
cyclic reports are shown in Unresolved links. A client can still have a reported
attachment to an eero in that group. The Offline and unassigned group holds
offline clients whose last-known eero is historical. The connected eero's
location is the eero's configured location. A bridge-mode network still has a
mesh gateway. Its upstream router is shown as unknown.

Ethernet connectors are solid. Green marks a connected link, yellow marks a
link negotiating below the reported Ethernet port rating, and red marks a
disconnected or disabled link. The comparison uses the lower port rating when
both ends of a wired mesh link report one. The chart shows previously wired
clients in red under Offline and unassigned when their last connection was
Ethernet. The node details show the negotiated speed and port rating when
available.

Only Wi-Fi connectors are dashed. Green marks strong Wi-Fi, yellow marks
medium and red marks weak. A wireless link with no signal reading appears
gray. Each connector keeps its color and line style for the full route from
parent to child. Adjacent routes have separate tracks. Group membership and
unverified links use solid gray.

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

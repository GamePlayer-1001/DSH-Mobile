/**
 * The computer's IPv4 addresses, from `os.networkInterfaces()`.
 *
 * Two lists:
 *   - `localIpv4`: addresses a request may arrive on (the Host allow-list);
 *   - `advertisedIpv4`: the ones the phone is told (bootstrap, QR codes, encrypted LAN, startup
 *     banner). It leaves out container and VM bridges too: they only exist inside the computer, so a
 *     phone given them keeps switching to addresses that never answer.
 *
 * Both leave out VM / Hyper-V adapters, proxy TUN addresses (198.18.0.0/15) and link-local ones.
 * Interfaces are judged by name only. VPNs (Tailscale, ZeroTier, WireGuard) and bridges that carry
 * the real network (`br0`, OpenWrt's `br-lan`, macOS `bridge100`) stay.
 */

/** VMware / VMnet, VirtualBox, Windows Hyper-V ("vEthernet (…)", which includes WSL and DockerNAT). */
const VIRTUAL_ADAPTER = /vmnet|vethernet|virtualbox|vmware/i;

/** Docker, Podman, libvirt, Kubernetes network plugins, LXC / LXD / Incus; Windows' Docker and WSL. */
const CONTAINER_INTERFACE = new RegExp(
	[
		"^docker", // docker0, docker_gwbridge, "DockerNAT"
		"^br-[0-9a-f]{12}$", // a Docker user network (not br-lan)
		"^veth",
		"^virbr",
		"^vnet\\d", // libvirt guest taps
		"^cni",
		"^flannel",
		"^cali[0-9a-f]",
		"^cilium",
		"^weave",
		"^kube-",
		"^podman",
		"^nerdctl",
		"^lxcbr",
		"^lxdbr",
		"^incusbr",
		"\\bwsl\\b",
	].join("|"),
	"i",
);

export const isContainerInterface = (name) => CONTAINER_INTERFACE.test(name);

const entries = (table) =>
	Object.entries(table).flatMap(([name, addrs]) => (addrs ?? []).map((iface) => ({ name, iface })));

const usable = ({ name, iface }) => {
	if (iface.family !== "IPv4" || iface.internal) return false;
	if (VIRTUAL_ADAPTER.test(name)) return false;
	const [a, b] = iface.address.split(".").map(Number);
	return !(a === 198 && (b === 18 || b === 19)) && !(a === 169 && b === 254);
};

export const localIpv4 = (table) => entries(table).filter(usable).map(({ iface }) => iface.address);

export const advertisedIpv4 = (table) =>
	entries(table).filter((e) => usable(e) && !isContainerInterface(e.name)).map(({ iface }) => iface.address);

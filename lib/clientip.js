// Client identification for rate limiting.
//
// X-Forwarded-For is a list that every proxy APPENDS to. Anything the client wrote itself sits at the LEFT of the list,
// so the leftmost entry is attacker-controlled and must never be trusted. Only entries added by proxies we operate or
// trust (counted from the RIGHT) are reliable, and how many such proxies exist is deployment knowledge that this code
// cannot guess. Therefore:
//   trustedHops = 0 (default): use the socket address and ignore every forwarding header.
//   trustedHops = N > 0      : the client is the Nth entry from the right of X-Forwarded-For. If the chain is shorter
//                              than N or the entry is not an IP address, fall back to the socket address.
//   clientIpHeader           : optional single-value header written by a trusted edge (only valid when the app cannot
//                              be reached except through that edge).
import net from "node:net";

/** IPv4 as-is, IPv4-mapped IPv6 unwrapped, other IPv6 reduced to its /64 so rotating addresses inside one subnet shares a key. */
export function normalizeIp(input) {
  let ip = String(input ?? "").trim();
  if (!ip) return "unknown";
  if (ip.startsWith("[") && ip.includes("]")) ip = ip.slice(1, ip.indexOf("]"));
  ip = ip.split("%")[0];
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) ip = mapped[1];
  const kind = net.isIP(ip);
  if (kind === 4) return ip;
  if (kind === 6) {
    const [head, tail = null] = ip.split("::");
    const left = head ? head.split(":") : [];
    const right = tail ? tail.split(":") : [];
    const groups = tail === null ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
    return groups.slice(0, 4).map(g => (g || "0").toLowerCase().replace(/^0+(?=.)/, "")).join(":") + "::/64";
  }
  return "unknown";
}

export function resolveClientIp({ remoteAddress, headers = {}, trustedHops = 0, clientIpHeader = null } = {}) {
  const socket = normalizeIp(remoteAddress);

  if (clientIpHeader) {
    const value = String(headers[clientIpHeader.toLowerCase()] ?? "").trim();
    if (value && !value.includes(",") && net.isIP(value)) return { key: normalizeIp(value), source: "header", reliable: true };
  }

  if (trustedHops > 0) {
    const chain = String(headers["x-forwarded-for"] ?? "").split(",").map(s => s.trim()).filter(Boolean);
    if (chain.length >= trustedHops) {
      const candidate = chain[chain.length - trustedHops];
      if (net.isIP(candidate)) return { key: normalizeIp(candidate), source: "x-forwarded-for", reliable: true };
    }
    return { key: socket, source: "socket", reliable: false };      // the chain does not look the way the configuration says
  }

  return { key: socket, source: "socket", reliable: false };
}

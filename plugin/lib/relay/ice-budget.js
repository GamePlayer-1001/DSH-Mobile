/** Keep the existing 24-frame signalling budget, with room for late IPv6/STUN/TURN candidates. */
import { isIP } from "node:net";

export function iceBucket(candidate) {
  const parts = candidate.trim().split(/\s+/), type = parts[7];
  if (type === "relay") return "relay";
  if (type === "srflx" || type === "prflx") return "reflexive";
  const ip = parts[4] ?? "";
  if (type === "host" && isIP(ip) === 6 && /^[23]/i.test(ip)) return "ipv6";
  return "host";
}

export class IceCandidateBudget {
  constructor(max = 24) {
    this.max = max; this.sent = 0; this.ended = false;
    this.counts = { host: 0, ipv6: 0, reflexive: 0, relay: 0 };
    this.seen = new Set(); this.pending = [];
  }
  offer(value) {
    if (this.ended || this.sent >= this.max || this.seen.has(value.candidate) || this.seen.size >= 256) return false;
    this.seen.add(value.candidate);
    const bucket = iceBucket(value.candidate), cap = bucket === "host" ? this.max - 12 : 4;
    if (this.counts[bucket] >= cap) {
      if (this.pending.length < 64) this.pending.push(value);
      return false;
    }
    this.counts[bucket]++; this.sent++;
    return true;
  }
  finish() {
    if (this.ended) return [];
    this.ended = true;
    const result = this.pending.splice(0, this.max - this.sent);
    this.pending.length = 0; this.sent += result.length;
    return result;
  }
}

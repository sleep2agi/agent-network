// RFC-044. Resolve immediately before connecting. The transport MUST bind to
// the returned IP, verify TLS against hostname and never follow redirects.
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

function deny(): never { throw new Error("invalid federation destination"); }

function ranges(cidrs: string, privateOnly = false): BlockList {
  const list = new BlockList();
  if (!cidrs.trim()) return list;
  for (const cidr of cidrs.split(",")) {
    const [ip, bits, ...extra] = cidr.trim().split("/");
    const family = isIP(ip);
    if (!family || ip.includes("%") || extra.length || !/^[1-9]\d{0,2}$/.test(bits ?? "") ||
        Number(bits) > (family === 4 ? 32 : 128)) deny();
    const type = family === 4 ? "ipv4" : "ipv6";
    if (privateOnly) {
      const min = family === 6 ? 7 : ip.startsWith("10.") ? 8 : ip.startsWith("172.") ? 12 : 16;
      if (!privateIPs.check(ip, type) || Number(bits) < min || (family === 6 && mapped.check(ip, type))) deny();
    }
    list.addSubnet(ip, Number(bits), type);
  }
  return list;
}

const privateIPs = ranges("10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7");
const nonPublicV4 = ranges("0.0.0.0/8,100.64.0.0/10,127.0.0.0/8,169.254.0.0/16,168.63.129.16/32,192.0.0.0/24,192.0.2.0/24,192.88.99.0/24,198.18.0.0/15,198.51.100.0/24,203.0.113.0/24,224.0.0.0/3");
const globalV6 = ranges("2000::/3");
const specialV6 = ranges("2001::/23,2001:db8::/32,2002::/16,3fff::/20");
const mapped = ranges("::ffff:0:0/96");

function checkIP(ip: string, allowed: BlockList): void {
  const family = isIP(ip);
  if (!family || ip.includes("%")) deny();
  const type = family === 4 ? "ipv4" : "ipv6";
  if (family === 6 && mapped.check(ip, type)) deny();
  if (privateIPs.check(ip, type)) {
    if (!allowed.check(ip, type)) deny();
    return;
  }
  if (family === 4 ? nonPublicV4.check(ip, type) :
      !globalV6.check(ip, type) || specialV6.check(ip, type)) deny();
}

/** Only HTTPS origins. Do not pass a user-controlled path to the transport. */
export function federationOrigin(input: string): string {
  if (typeof input !== "string" || input.length > 2048 || !/^https:\/\/[^/?#@\\\s]+\/?$/i.test(input) ||
      /[\x00-\x1f\x7f]/.test(input)) deny();
  let url: URL;
  try { url = new URL(input); } catch { return deny(); }
  const host = url.hostname.replace(/\.$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) deny();
  const literal = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(literal)) checkIP(literal, privateAllowlist());
  return url.origin;
}

const privateAllowlist = () => ranges(process.env.COMMHUB_FEDERATION_ALLOW_PRIVATE_CIDRS ?? "", true);

type Resolver = (host: string) => Promise<readonly { address: string }[]>;

export async function resolveFederationTarget(input: string,
  resolve: Resolver = host => lookup(host, { all: true, verbatim: true })) {
  const origin = federationOrigin(input);
  const hostname = new URL(origin).hostname.replace(/^\[|\]$/g, "");
  const allowed = privateAllowlist();
  let answers;
  try {
    answers = isIP(hostname) ? [{ address: hostname }] : await resolve(hostname);
  } catch { return deny(); }
  if (!answers.length) deny();
  for (const { address } of answers) checkIP(address, allowed);
  return Object.freeze({ origin, hostname, address: answers[0].address });
}

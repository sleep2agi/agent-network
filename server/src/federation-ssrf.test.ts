import { afterEach, beforeEach, expect, test } from "bun:test";
import { federationOrigin, resolveFederationTarget } from "./federation-ssrf";

const name = "COMMHUB_FEDERATION_ALLOW_PRIVATE_CIDRS";
const initial = process.env[name];
beforeEach(() => { delete process.env[name]; });
afterEach(() => {
  if (initial === undefined) delete process.env[name];
  else process.env[name] = initial;
});

const denied = "invalid federation destination";
const dns = (...addresses: string[]) => async () => addresses.map(address => ({ address }));

test("only HTTPS origins without credentials, paths, fragments or query strings", () => {
  expect(federationOrigin("https://Peer.Example:443/")).toBe("https://peer.example");
  for (const raw of ["http://peer.example", "file:///etc", "https://user@peer.example", "https://@peer.example",
    "https://peer.example/path", "https://peer.example/..", "https://peer.example?", "https://peer.example#",
    "https://peer.example\\x", "https://peer.example\n", "https://[::1", "https://LOCALHOST.", "https://a.localhost"]) {
    expect(() => federationOrigin(raw)).toThrow(denied);
  }
});

test("IP literals reject special destinations and noncanonical representations before DNS", async () => {
  for (const host of ["0", "127.1", "0x7f000001", "2130706433", "0177.0.0.1", "10.1.2.3", "172.31.255.255",
    "192.168.1.1", "169.254.169.254", "100.100.100.200", "168.63.129.16", "198.18.0.1", "224.0.0.1",
    "255.255.255.255", "[::]", "[::1]", "[fc00::1]", "[fd12::a]", "[fe80::1]", "[ff02::1]",
    "[::ffff:127.0.0.1]", "[::ffff:808:808]", "[::a00:1]", "[64:ff9b::a00:1]", "[2002:7f00:1::1]", "[2001:db8::1]"]) {
    await expect(resolveFederationTarget("https://" + host, dns("8.8.8.8"))).rejects.toThrow(denied);
  }
  expect((await resolveFederationTarget("https://[2606:4700:4700::1111]")).address).toBe("2606:4700:4700::1111");
  expect((await resolveFederationTarget("https://8.8.8.8")).address).toBe("8.8.8.8");
});

test("all DNS answers must pass on every connection and lookup failures are closed", async () => {
  const origin = "https://peer.example:8443";
  let queries = 0;
  const lookup = async () => [{ address: ++queries === 1 ? "1.1.1.1" : "127.0.0.1" }];
  expect(await resolveFederationTarget(origin, lookup)).toEqual({ origin, hostname: "peer.example", address: "1.1.1.1" });
  await expect(resolveFederationTarget(origin, lookup)).rejects.toThrow(denied);
  for (const ip of ["10.0.0.1", "::ffff:192.168.1.1", "::1", "fe80::1%eth0", "not-an-ip"]) {
    await expect(resolveFederationTarget(origin, dns("1.1.1.1", ip))).rejects.toThrow(denied);
  }
  await expect(resolveFederationTarget(origin, dns())).rejects.toThrow(denied);
  await expect(resolveFederationTarget(origin, async () => { throw Error("unavailable"); })).rejects.toThrow(denied);
});

test("explicit private CIDRs are narrow and never permit loopback, mapped IPs or link-local", async () => {
  process.env[name] = "10.8.0.0/16, fd12:3456::/48";
  expect((await resolveFederationTarget("https://10.8.0.1")).address).toBe("10.8.0.1");
  expect((await resolveFederationTarget("https://peer.example", dns("fd12:3456::1"))).address).toBe("fd12:3456::1");
  for (const ip of ["10.9.1.1", "172.16.0.1", "fd12:3457::1", "::ffff:10.8.0.1", "::1", "169.254.1.1"]) {
    await expect(resolveFederationTarget("https://peer.example", dns(ip))).rejects.toThrow(denied);
  }
  for (const invalid of ["0.0.0.0/0", "127.0.0.0/8", "10.0.0.0/7", "10.0.0.1/33", "::/0", "fd00::/129", "invalid"]) {
    process.env[name] = invalid;
    await expect(resolveFederationTarget("https://peer.example", dns("10.0.0.1"))).rejects.toThrow(denied);
  }
});

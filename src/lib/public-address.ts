import { BlockList, isIP } from "node:net";

/**
 * Which literal IP addresses are non-public destinations. Shared by the webhook
 * callback sender (src/events/webhook.ts) and the Web Push endpoint validator
 * (src/routes/push.ts) so both answer "is this IP safe to connect to?" identically.
 */
const blocked4 = new BlockList(),
  blocked6 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  blocked4.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["::", 96],
  ["::ffff:0:0", 96],
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const)
  blocked6.addSubnet(net, bits, "ipv6");
export function publicAddress(ip: string): boolean {
  const family = isIP(ip);
  return (
    family !== 0 &&
    (family === 4 || /^[23][0-9a-f]{3}:/i.test(ip)) &&
    !(family === 4 ? blocked4 : blocked6).check(
      ip,
      family === 4 ? "ipv4" : "ipv6",
    )
  );
}

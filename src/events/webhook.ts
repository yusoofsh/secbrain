import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";
import { publicAddress } from "../lib/public-address";
import { callbackUrl, type WebhookPost } from "./core.js";

export { publicAddress };
/** Resolve afresh for EVERY attempt and connect to that exact address, preserving TLS SNI. */
export const webhookPost: WebhookPost = async (url, headers, body) => {
  const deadline = Date.now() + 10000;
  const u = new URL(callbackUrl(url)),
    hostname = u.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(hostname)
    ? [{ address: hostname, family: isIP(hostname) }]
    : await new Promise<{ address: string; family: number }[]>(
        (resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("Callback DNS timeout")),
            5000,
          );
          lookup(hostname, { all: true })
            .then(resolve, reject)
            .finally(() => clearTimeout(timer));
        },
      );
  if (!addresses.length || addresses.some((a) => !publicAddress(a.address)))
    throw new Error("Non-public callback destination");
  const target = addresses[0];
  if (!target) throw new Error("No callback address");
  return new Promise((resolve, reject) => {
    const req = request(
      u.href,
      {
        method: "POST",
        headers,
        agent: false,
        servername: isIP(hostname) ? undefined : hostname,
        lookup: (_host, options, cb) => {
          if (typeof options === "object" && options.all)
            (
              cb as unknown as (
                error: null,
                addresses: { address: string; family: number }[],
              ) => void
            )(null, [target]);
          else cb(null, target.address, target.family);
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 16384) {
            response.destroy();
            reject(new Error("Callback response exceeds limit"));
          } else chunks.push(chunk);
        });
        response.on("error", reject);
        response.on("end", () => {
          let challenge: string | undefined;
          try {
            challenge = JSON.parse(
              Buffer.concat(chunks).toString("utf8"),
            ).challenge;
          } catch {
            /* receipt may have no body */
          }
          resolve({ status: response.statusCode ?? 0, challenge });
        });
      },
    );
    const timeout = setTimeout(
      () => req.destroy(new Error("Callback timeout")),
      Math.max(1, deadline - Date.now()),
    );
    req.on("error", reject);
    req.on("close", () => clearTimeout(timeout));
    req.end(body);
  });
};

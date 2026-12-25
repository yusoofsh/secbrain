/**
 * The EventHub caps are per owner. A tenant that fills its own 128-subscription
 * or 1000-delivery budget must not thereby deny the events feature to every
 * other tenant — the failure the whole-owner caps used to have.
 */
import { describe, it, expect } from "vitest";
import {
  EventHub,
  type EventStore,
  type Subscription,
  type Delivery,
  type EventDefinition,
} from "../../src/events/core.js";

const SIGNING_SECRET = "whsec_" + Buffer.alloc(32, 7).toString("base64");
const catalog: EventDefinition[] = [
  {
    name: "record.changed",
    description: "Record changed",
    delivery: ["webhook"],
    inputSchema: {
      type: "object",
      properties: {
        resource_id: { type: "string" },
        account_id: { type: "string" },
      },
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      properties: {
        resource_id: { type: "string" },
        account_id: { type: "string" },
      },
      required: ["resource_id"],
      additionalProperties: false,
    },
  },
];

class Store implements EventStore {
  s = new Map<string, Subscription>();
  d = new Map<string, Delivery>();
  async subscriptions() {
    return [...this.s.values()];
  }
  async deliveries() {
    return [...this.d.values()];
  }
  async putSubscription(s: Subscription) {
    this.s.set(s.id, structuredClone(s));
  }
  async putDelivery(d: Delivery) {
    this.d.set(d.id, structuredClone(d));
  }
  async deleteSubscription(id: string) {
    this.s.delete(id);
  }
  async deleteDelivery(id: string) {
    this.d.delete(id);
  }
}

/** A hub whose every verification challenge echoes back, so subscribes succeed. */
function hub(store: Store): EventHub {
  return new EventHub(
    catalog,
    store,
    async (_url, _headers, body) => {
      const data = JSON.parse(body);
      return data.type === "verification"
        ? { status: 200, challenge: data.challenge }
        : { status: 204 };
    },
    async () => true,
    () => Date.parse("2026-09-30T09:00:00Z"),
  );
}

const params = (args: Record<string, string> = {}) => ({
  name: "record.changed",
  arguments: args,
  delivery: {
    mode: "webhook",
    url: "https://callback.example.test/events",
    secret: SIGNING_SECRET,
  },
});

describe("EventHub per-owner caps", () => {
  it("caps active subscriptions per owner: owner A at 128 does not stop owner B", async () => {
    const store = new Store();
    const h = hub(store);
    for (let i = 0; i < 128; i++)
      await h.handle("events/subscribe", params({ resource_id: `r${i}` }), "owner-a");
    expect(store.s.size).toBe(128);

    const b = await h.handle("events/subscribe", params({ resource_id: "b" }), "owner-b");
    expect((b as any).id).toBeTruthy();
    expect(store.s.size).toBe(129);

    // Owner A is still refused once its own budget is full.
    await expect(
      h.handle("events/subscribe", params({ resource_id: "extra" }), "owner-a"),
    ).rejects.toMatchObject({ code: -32000 });
  });

  it("caps pending deliveries per owner: owner A's 1000-deep backlog does not block owner B's emit", async () => {
    const store = new Store();
    const h = hub(store);
    await h.handle("events/subscribe", params({ resource_id: "a" }), "owner-a");
    for (let i = 0; i < 1000; i++)
      await h.emit("record.changed", { resource_id: "a" }, `evt_a_${i}`, "2026-09-30T10:00:00Z");
    expect(store.d.size).toBe(1000);

    await h.handle("events/subscribe", params({ resource_id: "b" }), "owner-b");
    await h.emit("record.changed", { resource_id: "b" }, "evt_b_0", "2026-09-30T10:00:00Z");

    expect(store.d.size).toBe(1001);
    expect([...store.d.values()].filter((d) => d.event.eventId === "evt_b_0")).toHaveLength(1);
  });
});

// Run the same real HTTP walkthrough in the browser and the verification CLI.
// Only offer measurements and sanitized tracking fields reach the report.
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function check(condition, message) {
  if (!condition) throw Error(message);
}

export async function runJourney(origin, report = () => {}) {
  const signal = AbortSignal.timeout(90000);
  const request = async (path, token, body, headers = {}) => {
    const response = await fetch(new URL("/api/" + path, origin), {
      method: body ? "POST" : "GET",
      headers: {
        ...(body && { "content-type": "application/json" }),
        ...(token && { authorization: "Bearer " + token }),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Error("HTTP " + response.status + " during " + path.split("/")[0]);
    }
    return path.endsWith("/track") ? response : response.json();
  };
  const { customer, restaurant, rider, ticket, near } = await request(
    "demo/session",
    null,
    {},
  );
  const ride = (path, body) =>
    request("riders/" + rider.id + "/" + path, rider.token, body);
  const change = (id, actor, status) =>
    request("orders/" + id + "/status", actor.token, { status });
  const drops = [0.009, 0.021].map((offset) => ({
    ...near,
    lat: near.lat + offset,
  }));
  const ids = await Promise.all(
    drops.map(async (delivery) => {
      const { id } = await request(
        "orders",
        customer.token,
        {
          restaurant_id: restaurant.id,
          total: 29900,
          delivery,
        },
        { "Idempotency-Key": crypto.randomUUID() },
      );
      await request("demo/orders/" + id + "/pay", ticket, {});
      await change(id, restaurant, "ACCEPTED");
      const ready = await change(id, restaurant, "READY");
      check(
        ready.status === "READY" && ready.paid_at,
        "Payment or preparation incomplete",
      );
      return id;
    }),
  );
  report("ready", { ids });
  await ride("location", near);
  const until = Date.now() + 15000;
  let pending;
  do {
    await pause(350);
    pending = (await ride("offers")).offers.filter((o) =>
      ids.includes(o.order_id),
    );
  } while (pending.length < 2 && Date.now() < until);
  check(
    new Set(pending.map((o) => o.order_id)).size === 2,
    "Could not reserve both orders for the same rider",
  );
  await Promise.all(
    pending.map((o) => ride("offers/" + o.offer_id + "/accept", {})),
  );
  const receipts = await Promise.all(
    ids.map((id) => request("orders/" + id + "/dispatch", customer.token)),
  );
  check(
    receipts.every(
      (r) => r.attempts.filter((a) => a.state === "ACCEPTED").length === 1,
    ),
    "Missing assignment receipt",
  );
  report("assigned", { receipts });
  const { proposal } = await ride("route");
  check(
    proposal?.order_ids.every((id, i) => id === ids[i]),
    "No compatible pickup",
  );
  const route = await ride("route/pickup", { order_ids: ids });
  check(
    route.saved_m >= 100 && route.detour_m <= 400,
    "Route outside the detour limit",
  );
  const stream = await request("orders/" + ids[1] + "/track", customer.token);
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  const tracking = [];
  async function next(type, status) {
    while (true) {
      if (!buffer.includes("\n\n")) {
        const { value, done } = await reader.read();
        check(!done, "Tracking stream closed");
        buffer += value;
        continue;
      }
      const end = buffer.indexOf("\n\n");
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (!frame.startsWith("event: " + type + "\n")) continue;
      const event = JSON.parse(frame.split("data: ")[1]);
      check(
        event.order_id === ids[1] && event.status === status,
        "Unexpected tracking state",
      );
      const sample = {
        type,
        status,
        stops_before: event.stops_before,
        eta_seconds: event.eta_seconds,
      };
      tracking.push(sample);
      return sample;
    }
  }
  try {
    const initial = await next("snapshot", "PICKED_UP");
    check(
      initial.stops_before === 1 && initial.eta_seconds > 0,
      "Missing intermediate stop",
    );
    report("picked", { route, sample: initial });
    await pause(5000);
    await ride("location", drops[0]);
    const midway = await next("location", "PICKED_UP");
    check(
      midway.eta_seconds > 0 && midway.eta_seconds < initial.eta_seconds,
      "ETA did not decrease",
    );
    await change(ids[0], rider, "DELIVERED");
    report("first", { sample: midway });
    await pause(5000);
    await ride("location", drops[1]);
    const arrival = await next("location", "PICKED_UP");
    check(arrival.stops_before === 0, "First stop still outstanding");
    await change(ids[1], rider, "DELIVERED");
    const last = await next("status", "DELIVERED");
    check(last.eta_seconds === 0, "Missing delivery confirmation");
    const final = await Promise.all(
      ids.map((id) => request("orders/" + id, customer.token)),
    );
    check(
      final.every(
        (o, i) =>
          o.rider_id === rider.id &&
          o.route_stop === i + 1 &&
          o.status === "DELIVERED",
      ),
      "Delivery verification failed",
    );
    check((await ride("route")).stops.length === 0, "Open stops remain");
    report("done", { sample: last });
    return { route, receipts, tracking, delivered: final.length };
  } finally {
    await reader.cancel().catch(() => {});
  }
}

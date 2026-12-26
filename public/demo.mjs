export const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export function check(condition, message) {
  if (!condition) throw Error(message);
}

export async function demoSession(origin) {
  const signal = AbortSignal.timeout(90000);
  const send = (path, token, body, headers = {}) =>
    fetch(new URL("/api/" + path, origin), {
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
  const request = async (path, ...args) => {
    const response = await send(path, ...args);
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
  return {
    customer,
    restaurant,
    rider,
    ticket,
    near,
    change,
    ride,
    request,
    send,
  };
}

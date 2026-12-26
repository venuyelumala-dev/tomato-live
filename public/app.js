const $ = (s) => document.querySelector(s);
const icon = (n) =>
  `<svg class="i ${n}" aria-hidden="true"><use href="/store/icons.svg#${n}"/></svg>`;
const categories = {
  "All items": "layout-grid",
  Pizza: "pizza",
  Burgers: "sandwich",
  Pasta: "soup",
  Salads: "salad",
  Desserts: "cake-slice",
  Drinks: "cup-soda",
};
const dishes = [
  ["pizza", "Margherita Pizza", "Pizza", 299, 4.8, 20],
  ["burger", "Classic Cheeseburger", "Burgers", 249, 4.9, 15],
  ["pasta", "Penne Arrabbiata", "Pasta", 279, 4.7, 20],
  ["bowl", "Harvest Bowl", "Salads", 229, 4.8, 10],
  ["brownie", "Fudge Brownie", "Desserts", 149, 4.9, 10],
  ["pizza2", "Pepperoni Pizza", "Pizza", 399, 4.8, 25],
  ["coffee", "Iced Latte", "Drinks", 149, 4.7, 10],
  ["salad", "Garden Salad", "Salads", 199, 4.6, 10],
  ["cake", "Chocolate Cake", "Desserts", 199, 4.9, 15],
  ["burger2", "Smoky Burger Duo", "Burgers", 449, 4.7, 25],
  ["drink", "Mint Cooler", "Drinks", 119, 4.6, 10],
];
const areas = ["Hyderabad", "Madhapur", "Gachibowli", "Jubilee Hills"];
const state = JSON.parse(sessionStorage.tomato || "null") || {
  cart: {},
  orders: [],
  area: 0,
};
let favorites = JSON.parse(localStorage.favorites || "[]"),
  category = "All items",
  busy = false,
  toastTimer;
const save = () => (sessionStorage.tomato = JSON.stringify(state));
const page = () => location.hash.slice(1);
const btn = (action, label, cls = "outline", aria = "") =>
  `<button type="button" data-action="${action}" class="${cls}" ${aria ? 'aria-label="' + aria + '"' : ""}>${label}</button>`;
const entries = (o) => Object.entries(o);
const total = (c) => entries(c).reduce((a, [i, q]) => a + q * dishes[i][3], 0);
const qty = (i) =>
  state.cart[i]
    ? `<div class="stepper">${btn("minus:" + i, icon("minus"), "", "Remove one " + dishes[i][1])}${state.cart[i]}${btn("add:" + i, icon("plus"), "", "Add one " + dishes[i][1])}</div>`
    : btn("add:" + i, icon("plus"), "add", "Add " + dishes[i][1]);
function notice(t) {
  const el = $("#toast");
  el.textContent = t;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 3500);
}
function modal(title, body) {
  $("#panel").innerHTML =
    `<div class="row"><h2>${title}</h2>${btn("close", icon("x"), "round close", "Close")}</div>` +
    body +
    '<div role="alert" class="error"></div>';
  if (!$("dialog").open) $("dialog").showModal();
}
const empty = (title, action = "browse") =>
  `<div class="empty"><h3>${title}</h3>${btn(action, action === "browse" ? "Explore menu" : "Clear filters", "primary")}</div>`;
function cart() {
  const items = entries(state.cart);
  modal(
    "Your cart",
    items.length
      ? items
          .map(
            ([i, n]) =>
              `<div class="line"><img src="/store/images/${dishes[i][0]}.webp" alt=""><div class="grow"><b>${dishes[i][1]}</b><small>₹${n * dishes[i][3]}</small></div>${qty(i)}</div>`,
          )
          .join("") +
          `<p class="muted">Delivery to ${areas[state.area]} · Free delivery</p><div class="row price">Total <span>₹${total(state.cart)}</span></div><div class="info">Demo checkout uses a simulated payment. No money will be charged. You can run the restaurant and rider steps after checkout.</div>` +
          btn("checkout", "Place order · ₹" + total(state.cart), "primary full")
      : empty("Your cart is empty"),
  );
}
function render() {
  const orders = page() === "orders",
    fav = page() === "favorites";
  $("#hero").hidden = orders || fav;
  $("#categories").hidden = $("#filters").hidden = orders;
  $("#area").innerHTML =
    icon("map-pin") + areas[state.area] + icon("chevron-down");
  $("#cart").innerHTML =
    icon("shopping-bag") +
    "<span>Cart</span><b>" +
    Object.values(state.cart).reduce((a, b) => a + b, 0) +
    "</b>";
  document
    .querySelectorAll("nav a")
    .forEach((a) =>
      a.classList.toggle(
        "active",
        a.hash === (orders ? "#orders" : fav ? "#favorites" : "#menu"),
      ),
    );
  $("#title").textContent = orders
    ? "My orders"
    : fav
      ? "Favorites"
      : "Our menu";
  if (orders) {
    $("#grid").innerHTML =
      state.orders
        .map(
          (o, i) =>
            `<div class="order"><div class="row"><h3>Order #${o.id.slice(0, 8)}</h3><span class="status">${label(o)}</span></div><p class="muted">${entries(
              o.items,
            )
              .map(([k, q]) => q + " × " + dishes[k][1])
              .join(
                ", ",
              )} · ₹${total(o.items)} · ${areas[o.area]}</p>${btn("track:" + i, "View order " + icon("arrow-right"))}</div>`,
        )
        .join("") || empty("No orders yet");
    return;
  }
  $("#categories").innerHTML = entries(categories)
    .map(([c, ic]) =>
      btn("cat:" + c, icon(ic) + c, "chip " + (c === category ? "active" : "")),
    )
    .join("");
  const sort = $("select").value;
  const ids = dishes
    .map((d, i) => i)
    .filter(
      (i) =>
        (!fav || favorites.includes(i)) &&
        (category === "All items" || dishes[i][2] === category) &&
        dishes[i][1]
          .toLowerCase()
          .includes($("input").value.trim().toLowerCase()),
    );
  if (sort)
    ids.sort((i, j) => {
      let k = sort === "rating" ? 4 : sort === "time" ? 5 : 3;
      return (
        (dishes[i][k] - dishes[j][k]) *
        (sort === "rating" || sort === "high" ? -1 : 1)
      );
    });
  $("#grid").innerHTML =
    ids
      .map((i) => {
        const [img, name, , price, rating, min] = dishes[i],
          saved = favorites.includes(i);
        return `<article><div class="photo"><img src="/store/images/${img}.webp" alt="${name}">${btn("save:" + i, icon("heart"), "round " + (saved ? "saved" : ""), (saved ? "Unsave " : "Save ") + name)}</div><div class="details"><h3>${name}</h3><div class="meta">${icon("star")}<b>${rating}</b><span>·</span>${icon("clock-3")}${min}–${min + 5} min</div><div class="row"><b class="price">₹${price}</b>${qty(i)}</div></div></article>`;
      })
      .join("") ||
    (fav && !favorites.length
      ? empty("No favorites yet")
      : empty("No matching dishes", "clear"));
}
$("#explore").insertAdjacentHTML("beforeend", icon("arrow-down"));
$("#search").insertAdjacentHTML("afterbegin", icon("search"));
$("#sorting").insertAdjacentHTML(
  "afterbegin",
  icon("sliders-horizontal") + "<span>Sort by</span>" + icon("chevron-down"),
);
$("input").oninput = render;
$("select").onchange = (e) => {
  $("#sorting span").textContent = e.target.selectedOptions[0].text.replace(
    "Price: ",
    "",
  );
  render();
};
function reset() {
  category = "All items";
  $("input").value = "";
  $("select").value = "";
  $("#sorting span").textContent = "Sort by";
  render();
}
window.onhashchange = () => {
  if (page() !== "dishes") {
    reset();
    scrollTo(0, 0);
  }
};
async function api(path, token, body, headers = {}) {
  const res = await fetch("/api/" + path, {
    method: body ? "POST" : "GET",
    headers: {
      ...(token && { Authorization: "Bearer " + token }),
      ...(body && { "Content-Type": "application/json" }),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok)
    throw Error((await res.json()).error?.message || "Request failed");
  return res.json();
}
const label = (o) =>
  ({
    PLACED: o.paid ? "Order placed" : "Awaiting payment",
    ACCEPTED: "Preparing",
    READY: o.assigned ? "Rider assigned" : "Ready for pickup",
    PICKED_UP: "On the way",
    DELIVERED: "Delivered",
    CANCELLED: "Cancelled",
  })[o.status];
const done = (o) => ["DELIVERED", "CANCELLED"].includes(o.status);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function checkout() {
  const key = JSON.stringify([state.cart, state.area]);
  if (state.pending?.key !== key) {
    const session = await api("demo/session", null, {});
    state.pending = { key, session, requestId: crypto.randomUUID() };
    save();
  }
  const { session: s, requestId } = state.pending;
  const delivery = { ...s.near, lat: s.near.lat + 0.012 + state.area * 0.003 };
  const result = await api(
    "orders",
    s.customer.token,
    {
      restaurant_id: s.restaurant.id,
      total: total(state.cart) * 100,
      delivery,
    },
    { "Idempotency-Key": requestId },
  );
  const o = {
    id: result.id,
    session: s,
    items: state.cart,
    area: state.area,
    status: result.status,
    delivery,
    progress: 0,
  };
  state.orders.unshift(o);
  state.cart = {};
  delete state.pending;
  save();
  location.hash = "orders";
  render();
  track(o);
  await pay(o);
}
async function pay(o) {
  await api("demo/orders/" + o.id + "/pay", o.session.ticket, {});
  o.paid = true;
  save();
  refresh(o);
}
let current, stream;
function stop() {
  stream?.abort();
  current = null;
}
$("dialog").onclose = stop;
async function subscribe(o, signal) {
  while (!signal.aborted && !done(o)) {
    try {
      const res = await fetch("/api/orders/" + o.id + "/track", {
        headers: { Authorization: "Bearer " + o.session.customer.token },
        signal,
      });
      if (!res.ok) throw Error("Stream disconnected");
      let buffer = "";
      for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const data = buffer
            .slice(0, end)
            .split("\n")
            .find((x) => x.startsWith("data: "));
          buffer = buffer.slice(end + 2);
          if (!data || signal.aborted) continue;
          const event = JSON.parse(data.slice(6));
          if (event.type === "snapshot" && !busy) {
            o.status = event.status;
            o.assigned = !!event.rider_id;
            save();
          }
          o.eta = event.eta_seconds;
          if (event.location)
            o.position = Math.min(
              1,
              Math.max(
                0,
                (event.location.lat - o.session.near.lat) /
                  (o.delivery.lat - o.session.near.lat),
              ),
            );
          refresh(o);
        }
      }
    } catch {
      if (signal.aborted) return;
    }
    await wait(1500);
  }
}
function track(o) {
  stop();
  current = o;
  stream = new AbortController();
  modal(
    "Order #" + o.id.slice(0, 8),
    '<div id="summary"></div><div id="actions"></div><div class="questions"></div><div id="reply" role="status"></div>',
  );
  $(".questions").innerHTML =
    btn("where", "Where is my order?") + btn("why", "Why is it late?");
  refresh(o);
  subscribe(o, stream.signal);
}
function refresh(o) {
  render();
  if (current !== o || !$("#summary")) return;
  const delivered = o.status === "DELIVERED";
  $("#summary").innerHTML =
    `<p class="muted">${areas[o.area]} · ₹${total(o.items)} · Demo order</p><div class="track"><div class="row"><h3>${label(o)}</h3><b>${o.eta && !done(o) ? Math.ceil(o.eta / 60) + " min ETA" : ""}</b></div><div class="road">${icon("store")}${o.assigned ? icon("bike").replace("<svg", '<svg style="left:calc(' + (5 + 90 * (delivered ? 1 : o.position || 0)) + '% - 13px)"') : ""}${icon("house")}</div><small>${delivered ? "Delivery complete" : o.status === "CANCELLED" ? "Order closed" : "Simulated route · Live order updates"}</small></div>`;
  const action = !o.paid
    ? "Retry demo payment"
    : o.status === "PLACED"
      ? "Restaurant · Accept order"
      : o.status === "ACCEPTED"
        ? "Restaurant · Mark ready"
        : !o.assigned
          ? "Rider · Accept offer"
          : o.status === "READY"
            ? "Rider · Pick up order"
            : o.progress < 4
              ? "Rider · Move closer"
              : "Rider · Deliver order";
  $("#actions").innerHTML = done(o)
    ? ""
    : (o.paid
        ? btn(
            "run",
            busy ? "Updating order…" : "Run delivery demo",
            "primary full",
          )
        : "") +
      btn("next", action, o.paid ? "outline full" : "primary full") +
      (["PLACED", "ACCEPTED"].includes(o.status)
        ? btn("cancel", "Cancel order", "full")
        : "");
  $("#actions").style.marginBottom = "22px";
  $("#actions")
    .querySelectorAll("button")
    .forEach((b) => (b.disabled = busy));
}
const ping = (o, step = o.progress) =>
  api("riders/" + o.session.rider.id + "/location", o.session.rider.token, {
    ...o.session.near,
    lat:
      o.session.near.lat + ((o.delivery.lat - o.session.near.lat) * step) / 4,
  });
async function change(o, actor, status) {
  const r = await api("orders/" + o.id + "/status", actor.token, { status });
  o.status = r.status;
  save();
  refresh(o);
}
async function advance(o) {
  const { restaurant, rider } = o.session;
  if (!o.paid) return pay(o);
  if (o.status === "PLACED") return change(o, restaurant, "ACCEPTED");
  await ping(o);
  if (o.status === "ACCEPTED") return change(o, restaurant, "READY");
  if (!o.assigned) {
    const path = "riders/" + rider.id + "/offers";
    for (let i = 0; i < 14; i++) {
      const offer = (await api(path, rider.token)).offers.find(
        (f) => f.order_id === o.id,
      );
      if (offer) {
        await api(path + "/" + offer.offer_id + "/accept", rider.token, {});
        o.assigned = true;
        save();
        refresh(o);
        return;
      }
      await wait(500);
    }
    throw Error("Waiting for dispatch. Try again shortly.");
  }
  if (o.status === "READY") return change(o, rider, "PICKED_UP");
  if (o.progress < 4) {
    await ping(o, o.progress + 1);
    o.progress++;
    save();
    return;
  }
  await change(o, rider, "DELIVERED");
}
document.addEventListener("click", async (e) => {
  const target = e.target.closest("[data-action]");
  if (!target) return;
  const [act, arg] = target.dataset.action.split(":"),
    i = Number(arg);
  if (act === "close") return $("dialog").close();
  if (act === "browse") {
    $("dialog").close();
    location.hash = "menu";
    reset();
    return;
  }
  if (act === "clear") return reset();
  if (act === "area")
    return modal(
      "Delivery area",
      '<p class="muted">Choose a demo delivery location.</p>' +
        areas
          .map((a, j) =>
            btn(
              "pick:" + j,
              a + (j === state.area ? icon("check") : ""),
              "outline full",
            ),
          )
          .join(""),
    );
  if (act === "pick") {
    state.area = i;
    save();
    render();
    $("dialog").close();
    return;
  }
  if (act === "cat") {
    const x = $("#categories").scrollLeft;
    category = arg;
    render();
    $("#categories").scrollLeft = x;
    return;
  }
  if (act === "save") {
    favorites = favorites.includes(i)
      ? favorites.filter((x) => x !== i)
      : [...favorites, i];
    localStorage.favorites = JSON.stringify(favorites);
    render();
    return;
  }
  if (act === "track") return track(state.orders[i]);
  if (act === "cart") return cart();
  if (act === "where" || act === "why") {
    const o = current,
      reply = $("#reply");
    if (reply.dataset.pending) return;
    reply.dataset.pending = "yes";
    reply.textContent = "Checking your order…";
    try {
      const r = await api("support/ask", o.session.customer.token, {
        order_id: o.id,
        question: act === "where" ? "where is my order?" : "why is it late?",
      });
      reply.className = "info";
      reply.textContent = r.answer;
    } catch (err) {
      reply.textContent = err.message;
    } finally {
      delete reply.dataset.pending;
    }
    return;
  }
  if (busy) return notice("Please wait for the current action.");
  if (act === "add" || act === "minus") {
    state.cart[i] = (state.cart[i] || 0) + (act === "add" ? 1 : -1);
    if (!state.cart[i]) delete state.cart[i];
    save();
    render();
    if ($("dialog").open) cart();
    return;
  }
  const o = current;
  if ($(".error")) $(".error").textContent = "";
  busy = true;
  target.disabled = true;
  try {
    if (act === "checkout") {
      target.textContent = "Placing order…";
      await checkout();
    } else if (act === "cancel")
      await change(o, o.session.customer, "CANCELLED");
    else if (act === "next") await advance(o);
    else if (act === "run") {
      while (!done(o) && current === o) {
        await advance(o);
        if (!done(o)) await wait(o.status === "PICKED_UP" ? 5000 : 1300);
      }
    }
  } catch (err) {
    if (act === "checkout") target.textContent = "Retry checkout";
    if ($(".error")) $(".error").textContent = err.message;
    else notice(err.message);
  } finally {
    busy = false;
    target.disabled = false;
    if (current) refresh(current);
  }
});
render();

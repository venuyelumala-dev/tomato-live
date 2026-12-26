import { runJourney } from "./journey.mjs";
import { runRace } from "./race.mjs";

const $ = (selector) => document.querySelector(selector);
const run = $("#run"),
  message = $("#message"),
  table = $("#receipts");
const stages = [...document.querySelectorAll("#shared-panel .story li")];
const placeholder = table.firstElementChild;
const headings = [...document.querySelectorAll(".tickets th")].map(
  (cell) => cell.textContent,
);
const path = $("#way"),
  progress = $("#progress"),
  bike = $("#bike");
const total = path.getTotalLength();
const distance = (m) => (m / 1000).toFixed(1) + " km";
const time = (ms) => (ms === null ? "—" : (ms / 1000).toFixed(3) + " s");
let motion;
function draw(start, end, duration) {
  cancelAnimationFrame(motion);
  const began = performance.now();
  const frame = (now) => {
    const fraction = duration
      ? Math.min(1, Math.max(0, (now - began) / duration))
      : 1;
    const at = start + (end - start) * fraction;
    const { x, y } = path.getPointAtLength(at);
    bike.setAttribute("transform", "translate(" + x + " " + y + ")");
    progress.style.strokeDasharray = at + " " + total;
    if (fraction < 1) motion = requestAnimationFrame(frame);
  };
  motion = requestAnimationFrame(frame);
}

function showReceipts(receipts) {
  table.replaceChildren();
  for (const [i, receipt] of receipts.entries()) {
    const a = receipt.attempts.find((attempt) => attempt.state === "ACCEPTED");
    const row = table.insertRow();
    for (const value of [
      (i ? "B" : "A") + " · " + receipt.order_id.slice(0, 8),
      a.mode,
      a.open_orders,
      a.nearby_count,
      "#" + a.rider_rank,
      time(a.wait_ms),
      time(a.response_ms),
    ]) {
      const cell = row.insertCell();
      cell.dataset.label = headings[cell.cellIndex];
      cell.textContent = value;
      if (value === "SURGE") cell.className = "surge";
    }
  }
}
const duration = matchMedia("(prefers-reduced-motion: reduce)").matches
  ? 0
  : 5000;
const middle = Array.from({ length: Math.ceil(total) }, (_, i) => i).find(
  (i) => path.getPointAtLength(i).x >= 328,
);
const eta = (sample) => Math.ceil(sample.eta_seconds / 60) + " min to stop B";
function report(stage, { receipts, route, sample }) {
  const index = ["ready", "assigned", "picked", "first", "done"].indexOf(stage);
  stages[index].classList.add("complete");
  if (stage === "ready")
    message.textContent = "Waiting for two offers from the queue…";
  if (stage === "assigned") {
    showReceipts(receipts);
    message.textContent = "Both slots reserved. Checking the detour…";
  }
  if (stage === "picked") {
    $("#separate").textContent = distance(route.separate_m);
    $("#route").textContent = distance(route.route_m);
    $("#saved").textContent = distance(route.saved_m);
    message.textContent = "Live ETA · " + eta(sample) + " via A";
    progress.style.visibility = bike.style.visibility = "visible";
    draw(0, middle, duration);
  }
  if (stage === "first") {
    $("#pinA").classList.add("arrived");
    message.textContent = "Direct from A · " + eta(sample);
    draw(middle, total, duration);
  }
  if (stage === "done") {
    draw(total, total, 0);
    $("#pinB").classList.add("arrived");
    bike.style.visibility = "hidden";
    message.textContent = "Both deliveries verified. No stops left.";
    message.className = "notice good";
  }
}
run.onclick = async () => {
  run.disabled = true;
  run.firstElementChild.textContent = "Demo running…";
  message.className = "notice";
  message.textContent = "Creating two orders and verifying payments…";
  table.replaceChildren(placeholder);
  for (const step of stages) step.classList.remove("complete");
  for (const metric of document.querySelectorAll(
    "#shared-panel .metrics strong",
  ))
    metric.textContent = "—";
  for (const pin of document.querySelectorAll(".pins g"))
    pin.classList.remove("arrived");
  cancelAnimationFrame(motion);
  bike.style.visibility = progress.style.visibility = "hidden";
  try {
    await runJourney(location.origin, report);
  } catch (error) {
    cancelAnimationFrame(motion);
    message.textContent =
      "Demo stopped. " + error.message + ". Run again to start a new trip.";
    message.className = "notice error";
  } finally {
    run.disabled = false;
    run.firstElementChild.textContent = "Run again";
  }
};

function selectDemo() {
  const racing = location.hash === "#race";
  $("#shared-panel").hidden = racing;
  $("#race-panel").hidden = !racing;
  for (const link of document.querySelectorAll(".modes a")) {
    if (link.hash === (racing ? "#race" : "#shared"))
      link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
}
window.addEventListener("hashchange", selectDemo);
selectDemo();

const raceButton = $("#race-run");
const raceMessage = $("#race-message");
const download = $("#download");
const samples = $("#samples");
const blank = samples.firstElementChild;
const responses = $("#responses");
function resetRace() {
  if (download.hasAttribute("href")) URL.revokeObjectURL(download.href);
  download.removeAttribute("href");
  download.hidden = true;
  samples.replaceChildren(blank);
  responses.replaceChildren();
  for (let i = 1; i <= 6; i++) {
    const card = document.createElement("div");
    card.append(
      "Request " + i,
      document.createElement("strong"),
      document.createElement("span"),
    );
    card.firstElementChild.textContent = "—";
    card.lastElementChild.textContent = "Waiting";
    responses.append(card);
  }
  for (const metric of document.querySelectorAll("#race-panel .metrics strong"))
    metric.textContent = "—";
}
resetRace();

function showCheck(event, data) {
  if (event === "checkout") {
    $("#created").textContent = data.orders;
    raceMessage.textContent =
      data.requests +
      " checkout requests created " +
      data.orders +
      " orders. Waiting for offers…";
  }
  if (event === "response") {
    const card = responses.children[data.request - 1];
    card.className =
      data.status === 200
        ? "won"
        : data.status === 409
          ? "blocked"
          : "unexpected";
    card.firstElementChild.textContent = data.status;
    card.lastElementChild.textContent =
      data.status === 200
        ? "Accepted"
        : data.status === 409
          ? "Conflict"
          : "Error";
    $("#wins").textContent = responses.querySelectorAll(".won").length;
    $("#conflicts").textContent = responses.querySelectorAll(".blocked").length;
  }
  if (event === "waiting") {
    raceMessage.textContent =
      "Both slots are occupied. Delivering one order so the third can be assigned…";
  }
  if (event === "capacity") {
    blank.remove();
    const row = samples.insertRow();
    for (const value of [data.stage, data.pending, data.active, data.free])
      row.insertCell().textContent = value;
  }
}
raceButton.onclick = async () => {
  raceButton.disabled = true;
  raceButton.firstElementChild.textContent = "Testing…";
  resetRace();
  raceMessage.className = "notice";
  raceMessage.textContent = "Sending each checkout twice with the same key…";
  try {
    const result = await runRace(location.origin, showCheck);
    download.href = URL.createObjectURL(
      new Blob([JSON.stringify(result, null, 2)], { type: "application/json" }),
    );
    download.hidden = false;
    raceMessage.textContent =
      "Verified one winner, three deliveries and two free slots. Each order has one accepted offer.";
    raceMessage.className = "notice good";
  } catch (error) {
    raceMessage.textContent =
      "Test stopped. " + error.message + ". Run again to start a new session.";
    raceMessage.className = "notice error";
  } finally {
    raceButton.disabled = false;
    raceButton.firstElementChild.textContent = "Run again";
  }
};

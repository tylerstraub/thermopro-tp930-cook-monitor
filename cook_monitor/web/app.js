const palette = ["#f3f3ef", "#b7c5c9", "#aac2a3", "#91ceff"];
const tracePatterns = [[], [9, 4], [2, 4], [12, 4, 2, 4]];
const theme = getComputedStyle(document.documentElement);
const chartText = theme.getPropertyValue("--muted").trim();
const chartGrid = theme.getPropertyValue("--grid").trim();
const chartFont = theme.getPropertyValue("--mono").trim();
const canvas = document.querySelector("#chart");
const context = canvas.getContext("2d");
const status = document.querySelector("#status");
const empty = document.querySelector("#empty");
const legend = document.querySelector("#legend");
const probes = document.querySelector("#probes");
const visible = [true, true, true, true];
const names = ["Breast 1", "Breast 2", "Thigh", "Oven"];
const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const preciseClock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });
const datetime = (seconds) => new Date(seconds * 1000);
let targets = [];
let history = [];
let historyTime = 0;
let historyWindow;
let historyUnavailable = false;
let windowSeconds = 7200;
let snapshot;
let offline = false;

const cards = names.map((name, index) => {
  const card = document.createElement("article");
  card.className = "probe";
  card.innerHTML = '<h2 class="probe-name"><span></span><span class="channel"></span></h2>'
    + '<span class="temperature"><span>—</span><small hidden>°F</small></span><p class="probe-detail">Waiting for reading</p>';
  card.querySelector("h2 span").textContent = name;
  card.querySelector(".channel").textContent = `P${index + 1}`;
  probes.append(card);

  const trace = document.createElement("button");
  trace.type = "button";
  trace.className = "trace";
  trace.style.setProperty("--series", palette[index]);
  trace.setAttribute("aria-pressed", "true");
  trace.innerHTML = '<span class="swatch" aria-hidden="true"></span>';
  const traceName = document.createElement("span");
  traceName.textContent = name;
  trace.append(traceName);
  trace.addEventListener("click", () => {
    visible[index] = !visible[index];
    trace.setAttribute("aria-pressed", visible[index]);
    drawChart();
  });
  legend.append(trace);
  return {
    name: card.querySelector("h2 span"),
    traceName,
    temperature: card.querySelector(".temperature span"),
    detail: card.querySelector(".probe-detail"),
  };
});

function showReadings() {
  const reading = snapshot?.reading;
  const state = offline ? "offline" : snapshot?.status ?? "waiting";
  const demo = snapshot?.demo;
  const messages = {
    live: demo ? "Demo readings" : "Live",
    waiting: demo ? "Starting demo" : "Waiting for probe data",
    stale: demo ? "Demo · stale readings" : "Stale readings",
    offline: demo ? "Demo · dashboard offline" : "Dashboard offline",
    collector_error: "Restarting Bluetooth collector",
    recording_error: "Logging interrupted",
  };
  if (status.textContent !== messages[state]) status.textContent = messages[state];
  status.className = "status " + (demo && state === "live" ? "demo" : state);

  document.querySelector("#battery").textContent = reading?.battery == null ? "" : `Battery ${reading.battery}%`;
  document.querySelector("#updated").textContent = reading
    ? `Last reading at ${preciseClock.format(datetime(reading.time))}`
    : "Waiting for the first reading";

  const device = reading?.device;
  document.querySelector("#device-details").hidden = !device;
  if (device) {
    document.querySelector("#firmware").textContent = device.firmware ?? "Unavailable";
    document.querySelector("#model-code").textContent = device.model_code ?? "Unavailable";
    document.querySelector("#display-unit").textContent = device.display_unit ? `°${device.display_unit}` : "Unavailable";
    document.querySelector("#beeper").textContent = device.beeper_enabled == null
      ? "Unavailable" : device.beeper_enabled ? "On" : "Off";
    const alarms = device.alarm_modes ?? [];
    document.querySelector("#device-alarms").textContent = alarms.every((mode) => mode === "Off") && alarms.length === 4
      ? "Device alarms are off on all four probes."
      : "Device alarms · " + names.map((name, index) => `${name}: ${alarms[index] ?? "Unavailable"}`).join(" · ");
  }

  cards.forEach(({temperature, detail}, index) => {
    const value = reading?.temperatures[index];
    const target = targets[index];
    const reached = state === "live" && value != null && target != null && value >= target;
    temperature.textContent = value == null ? "—" : value.toFixed(1);
    temperature.nextElementSibling.hidden = value == null;
    detail.classList.toggle("reached", reached);
    if (value == null) {
      detail.textContent = reading?.statuses[index] ?? "Waiting for reading";
    } else if (reached) {
      detail.textContent = `${target}°F target reached`;
    } else {
      detail.textContent = target == null
        ? names[index] === "Oven" ? "Oven air" : "No target"
        : `${target}°F target`;
    }
  });
}

function drawChart() {
  const { width, height } = canvas.getBoundingClientRect();
  const scale = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  context.setTransform(scale, 0, 0, scale, 0, 0);

  const end = historyTime;
  const start = end - windowSeconds;
  const points = history.filter(([time]) => time >= start);
  const guides = [...new Set(targets.filter((target, index) => visible[index] && target != null))];
  let low = Infinity;
  let high = -Infinity;
  for (const [, ...temperatures] of points) {
    temperatures.forEach((value, index) => {
      if (visible[index] && value != null) {
        low = Math.min(low, value);
        high = Math.max(high, value);
      }
    });
  }

  const hasData = Number.isFinite(low);
  empty.hidden = hasData;
  empty.textContent = visible.some(Boolean)
    ? historyUnavailable ? "" : historyTime ? "No readings in this window" : "Waiting for history"
    : "Select a probe to show its trace";
  document.querySelector("#range-summary").textContent = historyUnavailable
    ? hasData ? "History unavailable · showing last chart" : "History unavailable"
    : hasData ? `${clock.format(datetime(points[0][0]))} – ${clock.format(datetime(points.at(-1)[0]))}` : "";
  if (!hasData || width < 130) return;

  for (const guide of guides) {
    low = Math.min(low, guide);
    high = Math.max(high, guide);
  }
  const step = [5, 10, 20, 25, 50, 100, 200, 500].find((value) => value >= (high - low) / 5) ?? 1000;
  low = Math.floor((low - step * 0.35) / step) * step;
  high = Math.ceil((high + step * 0.35) / step) * step;
  const fontSize = parseFloat(getComputedStyle(document.documentElement).fontSize) * .75;
  context.font = `${fontSize}px ${chartFont}`;
  const labelWidth = Math.max(context.measureText(`${low}°`).width, context.measureText(`${high}°`).width);
  const left = Math.max(width < 500 ? 43 : 57, labelWidth + 16);
  const right = width - (width < 500 ? 13 : 24);
  const top = Math.max(18, fontSize);
  const bottom = height - Math.max(34, fontSize + 18);
  const x = (time) => left + ((time - start) / windowSeconds) * (right - left);
  const y = (value) => bottom - ((value - low) / (high - low)) * (bottom - top);

  context.fillStyle = chartText;
  context.strokeStyle = chartGrid;
  context.textAlign = "right";
  context.textBaseline = "middle";
  for (let value = low; value <= high; value += step) {
    const offset = y(value);
    context.beginPath();
    context.moveTo(left, offset);
    context.lineTo(right, offset);
    context.stroke();
    context.fillText(`${value}°`, left - 9, offset);
  }

  context.textBaseline = "top";
  const labelSpacing = context.measureText(clock.format(datetime(end))).width + 12;
  const divisions = Math.min(width >= 580 ? 4 : 2, Math.max(1, Math.floor((right - left) / labelSpacing)));
  for (let i = 0; i <= divisions; i += 1) {
    const time = start + (windowSeconds * i) / divisions;
    context.textAlign = i === 0 ? "left" : i === divisions ? "right" : "center";
    const offset = x(time);
    context.beginPath();
    context.moveTo(offset, top);
    context.lineTo(offset, bottom);
    context.stroke();
    context.fillText(clock.format(datetime(time)), offset, bottom + 10);
  }

  context.setLineDash([5, 5]);
  context.strokeStyle = "#737775";
  for (const guide of guides) {
    context.beginPath();
    context.moveTo(left, y(guide));
    context.lineTo(right, y(guide));
    context.stroke();
  }
  context.setLineDash([]);
  context.fillStyle = chartText;
  context.textAlign = "left";
  context.textBaseline = "bottom";
  for (const guide of guides) {
    context.fillText(`${guide}° target`, left + 7, y(guide) - 3);
  }

  context.lineWidth = 2;
  visible.forEach((show, index) => {
    if (!show) return;
    context.setLineDash(tracePatterns[index]);
    context.strokeStyle = palette[index];
    context.fillStyle = palette[index];
    context.beginPath();
    let penDown = false;
    let lastPoint;
    for (const [time, ...temperatures] of points) {
      const value = temperatures[index];
      if (value == null) {
        penDown = false;
        continue;
      }
      lastPoint = [x(time), y(value)];
      if (penDown) context.lineTo(...lastPoint);
      else context.moveTo(...lastPoint);
      penDown = true;
    }
    context.stroke();
    if (lastPoint) {
      context.beginPath();
      context.rect(lastPoint[0] - 2.5, lastPoint[1] - 2.5, 5, 5);
      context.fill();
    }
  });
  context.setLineDash([]);
}

async function getJson(path) {
  const response = await fetch(path, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(response.statusText);
  return response.json();
}

let historyRequest = 0;
async function refreshHistory() {
  const request = ++historyRequest;
  try {
    const requestedWindow = windowSeconds;
    const cursor = historyWindow === requestedWindow ? history.at(-1)?.[0] : null;
    const query = cursor == null ? "" : `&after=${cursor}`;
    const data = await getJson(`/api/history?seconds=${windowSeconds}${query}`);
    if (request !== historyRequest) return;
    history = (cursor == null ? data.points : history.concat(data.points))
      .filter(([time]) => time >= data.time - windowSeconds);
    historyTime = data.time;
    historyWindow = requestedWindow;
    historyUnavailable = false;
    drawChart();
  } catch {
    if (request === historyRequest) {
      historyWindow = undefined;
      historyUnavailable = true;
      drawChart();
    }
  }
}

async function refresh() {
  try {
    const next = await getJson("/api/latest");
    if (snapshot && snapshot.session !== next.session) {
      historyRequest += 1;
      history = [];
      historyTime = 0;
      historyWindow = undefined;
      historyUnavailable = false;
      drawChart();
    }
    snapshot = next;
    targets = snapshot.targets;
    snapshot.probes?.forEach((label, index) => {
      if (names[index] !== label) {
        names[index] = label;
        cards[index].name.textContent = label;
        cards[index].traceName.textContent = label;
      }
    });
    offline = false;
  } catch {
    offline = true;
  }
  showReadings();
  refreshHistory();
  window.setTimeout(refresh, 3000);
}

document.querySelectorAll("[data-window]").forEach((button) => {
  button.addEventListener("click", () => {
    windowSeconds = Number(button.dataset.window);
    document.querySelector('[data-window][aria-pressed="true"]').setAttribute("aria-pressed", "false");
    button.setAttribute("aria-pressed", "true");
    refreshHistory();
  });
});
new ResizeObserver(drawChart).observe(canvas);
refresh();

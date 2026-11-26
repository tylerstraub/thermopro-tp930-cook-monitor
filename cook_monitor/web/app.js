const palette = ["#f3f3ef", "#b7c5c9", "#aac2a3", "#91ceff"];
const tracePatterns = [[], [9, 4], [2, 4], [12, 4, 2, 4]];
const theme = getComputedStyle(document.documentElement);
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

const scrubber = document.querySelector("#scrubber");
const follow = document.querySelector("#follow-latest");
const sampleMode = document.querySelector("#sample-mode");
const sampleTime = document.querySelector("#sample-time");
const zoomIn = document.querySelector("#zoom-in");
const zoomOut = document.querySelector("#zoom-out");
const timelineStart = document.querySelector("#timeline-start");
const timelineEnd = document.querySelector("#timeline-end");
const zoomLevel = document.querySelector("#zoom-level");
const timelineSteps = Number(scrubber.max);
const chartHelp = document.querySelector("#chart-help");
const defaultCamera = { yaw: -0.25, pitch: 0.27 };
const camera = { ...defaultCamera };
let orbit = true;
let zoom = 1;
let inspection = null;
let hover = null;
let drag = null;
let chartFrame = null;
let hitTest = null;
let frame;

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
  const sample = document.createElement("span");
  sample.className = "sample-value";
  sample.textContent = "—";
  trace.append(traceName, sample);
  trace.addEventListener("click", () => {
    visible[index] = !visible[index];
    trace.setAttribute("aria-pressed", visible[index]);
    drawChart();
  });
  legend.append(trace);
  return {
    name: card.querySelector("h2 span"),
    traceName,
    sample,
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

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function bounds(through, requestedEnd) {
  const span = windowSeconds / zoom;
  const end = clamp(requestedEnd, through - windowSeconds + span, through);
  return { start: end - span, end, span };
}

function beginInspection() {
  if (!inspection && chartFrame?.points.length) {
    const { source, through, end, last } = chartFrame;
    // History refreshes replace the array, so this view keeps its own stable snapshot.
    inspection = { source, through, end, time: last };
    hover = null;
  }
  return inspection;
}

function followLatest() {
  inspection = null;
  hover = null;
}

function drawChart() {
  frame ??= requestAnimationFrame(() => {
    frame = undefined;
    renderChart();
  });
}

function updateReadout(view) {
  const { points, first, last } = view;
  const wanted = inspection ? inspection.time : hover;
  const point = wanted == null ? points.at(-1) : points[nearestIndex(points, wanted)];
  const following = inspection == null;
  if (!point) sampleMode.textContent = "No sample";
  else if (point.slice(1).every((value) => value == null)) sampleMode.textContent = "No probe readings";
  else if (following) sampleMode.textContent = hover == null ? "Latest sample" : "Inspecting";
  else sampleMode.textContent = Math.abs(point[0] - wanted) < 1 ? "Pinned sample" : "Nearest sample";

  sampleTime.textContent = point ? preciseClock.format(datetime(point[0])) : "—";
  if (point) sampleTime.dateTime = datetime(point[0]).toISOString();
  else sampleTime.removeAttribute("datetime");
  cards.forEach(({ sample }, channel) => {
    const value = point?.[channel + 1];
    sample.textContent = value == null ? "—" : `${value.toFixed(1)}°`;
  });

  const hasTimeline = points.length > 1 && last > first;
  scrubber.disabled = !hasTimeline;
  const position = following || !hasTimeline ? timelineSteps
    : Math.round(timelineSteps * clamp((inspection.time - first) / (last - first), 0, 1));
  if (Number(scrubber.value) !== position) scrubber.value = position;
  scrubber.setAttribute("aria-valuetext", point ? preciseClock.format(datetime(inspection?.time ?? last)) : "No sample");
  const timeLabel = last - first < 600 ? preciseClock : clock;
  timelineStart.textContent = points.length ? timeLabel.format(datetime(first)) : "—";
  timelineEnd.textContent = points.length ? timeLabel.format(datetime(last)) : "—";
  follow.disabled = !inspection && points.length === 0;
  follow.setAttribute("aria-pressed", following);
  zoomIn.disabled = zoom >= 16 || !view.through;
  zoomOut.disabled = zoom <= 1;
  zoomLevel.textContent = `${Number(zoom.toFixed(1))}×`;
  return wanted == null ? null : point;
}

function nearestIndex(points, time) {
  let left = 0;
  let right = points.length - 1;
  while (left < right) {
    const middle = (left + right) >> 1;
    if (points[middle][0] < time) left = middle + 1;
    else right = middle;
  }
  return left > 0 && time - points[left - 1][0] < points[left][0] - time ? left - 1 : left;
}

function projector(width, height) {
  const left = width < 480 ? 46 : 60;
  const right = width - (width < 480 ? 27 : 53);
  const top = 32;
  const bottom = height - 59;
  if (!orbit) return (x, y) => [left + x * (right - left), bottom - y * (bottom - top)];

  const cosYaw = Math.cos(camera.yaw);
  const sinYaw = Math.sin(camera.yaw);
  const cosPitch = Math.cos(camera.pitch);
  const sinPitch = Math.sin(camera.pitch);
  const project = (time, temperature, lane) => {
    const x = (time - 0.5) * 3.4;
    const y = (temperature - 0.5) * 1.75;
    const z = (lane - 0.5) * 1.2;
    const rotatedDepth = -x * sinYaw + z * cosYaw;
    const perspective = 5 / (5 - y * sinPitch - rotatedDepth * cosPitch);
    return [
      (x * cosYaw + z * sinYaw) * perspective,
      (y * cosPitch - rotatedDepth * sinPitch) * perspective,
    ];
  };
  const corners = [0, 1].flatMap((x) => [0, 1].flatMap((y) => [0, 1].map((z) => project(x, y, z))));
  const minX = Math.min(...corners.map(([x]) => x));
  const maxX = Math.max(...corners.map(([x]) => x));
  const minY = Math.min(...corners.map(([, y]) => y));
  const maxY = Math.max(...corners.map(([, y]) => y));
  return (x, y, z) => {
    const [px, py] = project(x, y, z);
    return [left + (px - minX) * (right - left) / (maxX - minX),
      bottom - (py - minY) * (bottom - top) / (maxY - minY)];
  };
}

function chartPath(points, color, fill = null) {
  context.beginPath();
  context.moveTo(...points[0]);
  for (let index = 1; index < points.length; index += 1) context.lineTo(...points[index]);
  if (fill) {
    context.closePath();
    context.fillStyle = fill;
    context.fill();
  }
  if (color) {
    context.strokeStyle = color;
    context.stroke();
  }
}

function chartLabel(text, [x, y], { dx = 0, dy = 0, align = "left", color = "#a3a5a5" } = {}) {
  context.fillStyle = color;
  context.textAlign = align;
  context.fillText(text, x + dx, y + dy);
}

function chartDot([x, y], color, radius) {
  context.beginPath();
  context.arc(x, y, radius, 0, Math.PI * 2);
  context.fillStyle = color;
  context.fill();
}

function renderChart() {
  const { width, height } = canvas.getBoundingClientRect();
  const scale = Math.min(2, window.devicePixelRatio || 1);
  const pixelWidth = Math.round(width * scale);
  const pixelHeight = Math.round(height * scale);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  context.setTransform(scale, 0, 0, scale, 0, 0);
  context.clearRect(0, 0, width, height);
  hitTest = null;

  const source = inspection?.source ?? history;
  const through = inspection?.through ?? historyTime;
  const { start, end, span } = bounds(through, inspection?.end ?? through);
  const displayed = source.filter(([time]) => time >= start && time <= end);
  chartFrame = { source, through, start, end, span, points: displayed,
    first: displayed[0]?.[0], last: displayed.at(-1)?.[0] };
  if (hover != null && (hover < start || hover > end)) hover = null;
  const displayClock = span < 600 ? preciseClock : clock;
  const marker = updateReadout(chartFrame);
  const guides = targets.map((target, index) => visible[index] && target != null ? target : null);
  let low = Infinity;
  let high = -Infinity;
  for (const point of displayed) {
    visible.forEach((show, index) => {
      const value = point[index + 1];
      if (show && value != null) {
        low = Math.min(low, value);
        high = Math.max(high, value);
      }
    });
  }
  const hasData = Number.isFinite(low);
  empty.hidden = hasData;
  empty.textContent = !visible.some(Boolean) ? "Select a probe to show its trace"
    : historyUnavailable ? "Temperature history unavailable"
    : through ? "No readings in this window" : "Waiting for temperature history";
  document.querySelector("#range-summary").textContent = historyUnavailable
    ? hasData ? "History unavailable · showing last chart" : "History unavailable"
    : through ? `${inspection ? "Reviewing history" : "Temperature history"} · ${displayClock.format(datetime(start))} – ${displayClock.format(datetime(end))}`
    : "Temperature history";
  if (!hasData || width < 130) return;

  for (const target of guides) {
    if (target == null) continue;
    low = Math.min(low, target);
    high = Math.max(high, target);
  }
  const step = [5, 10, 20, 25, 50, 100, 200, 500].find((value) => value >= (high - low) / 5) ?? 1000;
  low = Math.floor((low - step * .35) / step) * step;
  high = Math.ceil((high + step * .35) / step) * step;

  const project = projector(width, height);
  const temp = (value) => (value - low) / (high - low);
  const elapsed = (time) => (time - start) / span;
  const floor = (x, z = 1) => project(x, 0, z);
  const divisions = width < 470 ? 2 : width < 720 || span < 600 ? 4 : 6;
  const grid = "#3b3d3d";
  const minorGrid = "#292b2b";
  context.font = `${width < 480 ? 10 : 11}px ${chartFont}`;
  context.textBaseline = "middle";
  context.lineWidth = 1;
  context.lineJoin = "round";
  context.lineCap = "round";

  if (orbit) {
    chartPath([floor(0, 0), floor(1, 0), floor(1), floor(0)], grid, "#151616");
    chartPath([floor(0, 0), floor(1, 0), project(1, 1, 0), project(0, 1, 0)], grid, "#121313");
    chartPath([floor(0, 0), project(0, 1, 0), project(0, 1, 1), floor(0)], grid, "#181a1a");
  }
  for (let value = low; value <= high; value += step) {
    const y = temp(value);
    chartPath([project(0, y, 0), project(1, y, 0)], grid);
    if (orbit) chartPath([project(0, y, 0), project(0, y, 1)], minorGrid);
    chartLabel(`${value}°`, project(0, y, 1), { dx: -9, align: "right" });
  }
  for (let index = 0; index <= divisions; index += 1) {
    const x = index / divisions;
    chartPath([project(x, 1, 0), floor(x, 0), floor(x)], index % 2 ? minorGrid : grid);
    chartLabel(displayClock.format(datetime(start + span * x)), floor(x), {
      dy: 16,
      align: index === 0 ? "left" : index === divisions ? "right" : "center",
    });
  }
  chartLabel("°F", project(0, 1, 1), { dx: -9, dy: -15, align: "right", color: "#d2d5d2" });

  if (!orbit) {
    for (const target of new Set(guides)) {
      if (target == null) continue;
      const y = temp(target);
      context.setLineDash([4, 6]);
      chartPath([project(0, y), project(1, y)], "#a3a5a585");
      context.setLineDash([]);
      chartLabel(`${target}° target`, project(0, y), { dx: 8, dy: -8 });
    }
  }

  const projected = [];
  visible.forEach((show, index) => {
    if (!show) return;
    const lane = (index + .5) / visible.length;
    const color = palette[index];
    const target = guides[index];
    if (orbit) chartPath([floor(0, lane), floor(1, lane)], color + "44");
    if (orbit && target != null) {
      const y = temp(target);
      context.setLineDash([4, 6]);
      chartPath([project(0, y, lane), project(1, y, lane)], color + "88");
      context.setLineDash([]);
      if (width >= 680) {
        chartLabel(`${target}° target`, project(0, y, lane), { dx: 8, dy: -8, color });
      }
    }
    let segment = [];
    let last;
    const drawSegment = () => {
      if (!segment.length) return;
      if (orbit && segment.length > 1) {
        const ribbon = context.createLinearGradient(0, 24, 0, height - 36);
        ribbon.addColorStop(0, color + "34");
        ribbon.addColorStop(1, color + "0a");
        chartPath([...segment, floor(segment.at(-1).time, lane), floor(segment[0].time, lane)], null, ribbon);
      }
      if (segment.length === 1) chartDot(segment[0], color, 2);
      else {
        context.lineWidth = 5;
        chartPath(segment, color + "28");
        context.lineWidth = 1.8;
        context.setLineDash(tracePatterns[index]);
        chartPath(segment, color);
        context.setLineDash([]);
        context.lineWidth = 1;
      }
      last = segment.at(-1);
      segment = [];
    };
    for (const point of displayed) {
      const value = point[index + 1];
      if (value == null) {
        drawSegment();
        continue;
      }
      const x = elapsed(point[0]);
      const pixel = project(x, temp(value), lane);
      pixel.time = x;
      segment.push(pixel);
      if (orbit) projected.push([pixel, point[0]]);
    }
    drawSegment();
    if (last) {
      chartDot(last, color + "40", 6);
      chartDot(last, color, 3);
    }
    if (orbit && width >= 640) {
      chartLabel(`P${index + 1}`, floor(1, lane), { dx: 8, dy: -1, color });
    }
  });

  if (marker) {
    const x = elapsed(marker[0]);
    const cursor = elapsed(clamp(inspection?.time ?? marker[0], start, end));
    context.setLineDash([3, 5]);
    chartPath([project(cursor, 1, 0), floor(cursor, 0), floor(cursor)], "#e7e9e5a0");
    context.setLineDash([]);
    visible.forEach((show, index) => {
      const value = marker[index + 1];
      if (!show || value == null) return;
      const lane = (index + .5) / visible.length;
      const pixel = project(x, temp(value), lane);
      chartDot(pixel, "#f3f3ef", 5);
      chartDot(pixel, palette[index], 3);
    });
  }

  hitTest = (x, y) => {
    const left = floor(0)[0];
    const right = floor(1)[0];
    let nearest = start + clamp((x - left) / (right - left), 0, 1) * span;
    let distance = 22 ** 2;
    for (const [[px, py], time] of projected) {
      const squared = (px - x) ** 2 + (py - y) ** 2;
      if (squared < distance) {
        nearest = time;
        distance = squared;
      }
    }
    return displayed[nearestIndex(displayed, nearest)]?.[0];
  };
}

function changeZoom(factor, pointerTime) {
  if (!chartFrame?.through) return;
  const next = clamp(zoom * factor, 1, 16);
  if (next === zoom) return;
  if (pointerTime != null) {
    const view = beginInspection();
    if (view) view.time = pointerTime;
  }
  if (inspection) {
    const { start, end, span } = bounds(inspection.through, inspection.end);
    const anchor = clamp(inspection.time, start, end);
    inspection.end = anchor + (end - anchor) / span * (windowSeconds / next);
  }
  zoom = next;
  hover = null;
  drawChart();
}

function selectTime(time) {
  if (time == null) return;
  const view = beginInspection();
  if (!view) return;
  view.time = time;
  drawChart();
}

function pointerSample(event) {
  const rect = canvas.getBoundingClientRect();
  return hitTest?.(event.clientX - rect.left, event.clientY - rect.top);
}

canvas.addEventListener("pointerdown", (event) => {
  if (!event.isPrimary || event.button !== 0) return;
  canvas.setPointerCapture(event.pointerId);
  drag = { x: event.clientX, y: event.clientY, ...camera, moved: false };
});

canvas.addEventListener("pointermove", (event) => {
  if (!event.isPrimary) return;
  if (drag) {
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    drag.moved ||= Math.hypot(dx, dy) > 4;
    if (!drag.moved) return;
    if (orbit) {
      camera.yaw = clamp(drag.yaw + dx * .005, -.7, .7);
      camera.pitch = clamp(drag.pitch + dy * .005, .04, .72);
      hover = null;
      drawChart();
    } else selectTime(pointerSample(event));
  } else if (!inspection) {
    const next = pointerSample(event) ?? null;
    if (next !== hover) {
      hover = next;
      drawChart();
    }
  }
});

canvas.addEventListener("pointerup", (event) => {
  if (!event.isPrimary || !drag) return;
  if (!drag.moved) selectTime(pointerSample(event));
  drag = null;
});
canvas.addEventListener("lostpointercapture", () => { drag = null; });
canvas.addEventListener("pointerleave", () => {
  if (hover == null) return;
  hover = null;
  drawChart();
});
canvas.addEventListener("wheel", (event) => {
  const delta = event.deltaY || event.deltaX;
  if (!event.shiftKey || event.ctrlKey || event.metaKey || !chartFrame?.through || !delta) return;
  event.preventDefault();
  changeZoom(delta < 0 ? 1.35 : 1 / 1.35, pointerSample(event));
}, { passive: false });

canvas.addEventListener("keydown", (event) => {
  const actions = {
    ArrowLeft: () => { if (orbit) camera.yaw = clamp(camera.yaw - .1, -.7, .7); },
    ArrowRight: () => { if (orbit) camera.yaw = clamp(camera.yaw + .1, -.7, .7); },
    ArrowUp: () => { if (orbit) camera.pitch = clamp(camera.pitch - .08, .04, .72); },
    ArrowDown: () => { if (orbit) camera.pitch = clamp(camera.pitch + .08, .04, .72); },
    "+": () => changeZoom(2),
    "-": () => changeZoom(.5),
    Escape: () => followLatest(),
  };
  if (!Object.hasOwn(actions, event.key)) return;
  if (!orbit && event.key.startsWith("Arrow")) return;
  event.preventDefault();
  actions[event.key]();
  drawChart();
});

document.querySelectorAll("[data-view]").forEach((button) => {
  button.addEventListener("click", () => {
    orbit = button.dataset.view === "3d";
    document.querySelector('[data-view][aria-pressed="true"]').setAttribute("aria-pressed", "false");
    button.setAttribute("aria-pressed", "true");
    canvas.classList.toggle("flat", !orbit);
    chartHelp.textContent = orbit
      ? "Drag to orbit · +/− to zoom · Select to pin"
      : "Drag to inspect · +/− to zoom · Select to pin";
    drawChart();
  });
});
zoomIn.addEventListener("click", () => changeZoom(2));
zoomOut.addEventListener("click", () => changeZoom(.5));
follow.addEventListener("click", () => {
  if (inspection) followLatest();
  else beginInspection();
  drawChart();
});
scrubber.addEventListener("pointerdown", event => {
  if (event.isPrimary && event.button === 0) {
    beginInspection();
    drawChart();
  }
});
scrubber.addEventListener("input", () => {
  if (!chartFrame?.points.length) return;
  const { first, last } = chartFrame;
  selectTime(first + Number(scrubber.value) / timelineSteps * (last - first));
});
scrubber.addEventListener("keydown", (event) => {
  const points = chartFrame?.points;
  if (!points?.length) return;
  if (event.key === "Escape") {
    followLatest();
    drawChart();
    return;
  }
  if (event.key === "Home" || event.key === "End") {
    event.preventDefault();
    selectTime(points.at(event.key === "Home" ? 0 : -1)[0]);
    return;
  }
  if (!event.key.startsWith("Arrow")) return;
  event.preventDefault();
  const current = inspection ? nearestIndex(points, inspection.time) : points.length - 1;
  const direction = event.key === "ArrowRight" || event.key === "ArrowUp" ? 1 : -1;
  selectTime(points[clamp(current + direction, 0, points.length - 1)][0]);
});
document.querySelector("#reset-camera").addEventListener("click", () => {
  Object.assign(camera, defaultCamera);
  zoom = 1;
  followLatest();
  drawChart();
});

async function getJson(path) {
  const response = await fetch(path, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(response.statusText);
  return response.json();
}

let historyRequest = 0;
let pendingHistory = null;
async function refreshHistory({ replace = false } = {}) {
  if (pendingHistory != null && !replace) return;
  const request = ++historyRequest;
  pendingHistory = request;
  try {
    const requestedWindow = windowSeconds;
    const cursor = historyWindow === requestedWindow ? history.at(-1)?.[0] : null;
    const query = cursor == null ? "" : `&after=${cursor}`;
    const data = await getJson(`/api/history?seconds=${requestedWindow}${query}`);
    if (request !== historyRequest) return;
    history = (cursor == null ? data.points : history.concat(data.points))
      .filter(([time]) => time >= data.time - requestedWindow);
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
  } finally {
    if (pendingHistory === request) pendingHistory = null;
  }
}

async function refresh() {
  try {
    const next = await getJson("/api/latest");
    if (snapshot && snapshot.session !== next.session) {
      historyRequest += 1;
      pendingHistory = null;
      history = [];
      chartFrame = null;
      followLatest();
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
    const next = Number(button.dataset.window);
    if (next === windowSeconds) return;
    windowSeconds = next;
    zoom = 1;
    followLatest();
    drawChart();
    document.querySelector('[data-window][aria-pressed="true"]').setAttribute("aria-pressed", "false");
    button.setAttribute("aria-pressed", "true");
    refreshHistory({ replace: true });
  });
});
new ResizeObserver(drawChart).observe(canvas);
refresh();

function mountTurkeyHologram(canvas) {
  const ink = canvas.getContext("2d");
  if (!ink) return;

  const turn = Math.PI * 2;
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const outlines = [];
  const mesh = [];

  function ellipsoid(center, radius, rows, sides, tilt = 0) {
    const rings = Array.from({length: rows + 1}, (_, row) => {
      const latitude = Math.PI * row / rows;
      return Array.from({length: sides}, (_, side) => {
        const longitude = turn * side / sides;
        const x = radius[0] * Math.sin(latitude) * Math.cos(longitude);
        const y = radius[1] * Math.cos(latitude);
        const z = radius[2] * Math.sin(latitude) * Math.sin(longitude);
        return [center[0] + x, center[1] + y * Math.cos(tilt) - z * Math.sin(tilt),
          center[2] + y * Math.sin(tilt) + z * Math.cos(tilt)];
      });
    });
    rings.slice(1, -1).forEach((ring) => mesh.push([...ring, ring[0]]));
    for (let side = 0; side < sides; side += 1) mesh.push(rings.map((ring) => ring[side]));
  }

  // The tail fans out behind the body. Each feather bends back along its length.
  for (let index = -4; index <= 4; index += 1) {
    const angle = index * .29;
    const length = 1.22 - Math.abs(index) * .044;
    const feather = (along, across) => [
      Math.sin(angle) * along + Math.cos(angle) * across,
      -.12 + Math.cos(angle) * along - Math.sin(angle) * across,
      -.43 - along * .30 - along * along * .09,
    ];
    const root = feather(.16, 0);
    outlines.push([
      root, feather(length * .65, -.105), feather(length * .91, -.13),
      feather(length, -.068), feather(length, .068), feather(length * .91, .13),
      feather(length * .65, .105), root,
    ]);
    mesh.push([root, feather(length, 0)]);
  }
  ellipsoid([0, -.18, -.02], [.45, .39, .57], 6, 12);
  ellipsoid([0, .13, .46], [.17, .34, .16], 5, 8, .36);
  ellipsoid([0, .47, .63], [.13, .141, .15], 4, 9);
  outlines.push([[-.085, .45, .72], [0, .43, .9], [.085, .45, .72], [0, .50, .76], [-.085, .45, .72]]);
  outlines.push([[0, .43, .76], [.025, .32, .72], [0, .285, .68], [-.025, .34, .71], [0, .43, .76]]);

  for (const side of [-1, 1]) {
    outlines.push([
      [side * .25, .04, .27], [side * .43, -.05, .19], [side * .45, -.19, -.02],
      [side * .29, -.37, -.43], [side * .33, -.15, -.38], [side * .25, .04, .27],
    ]);
    mesh.push([[side * .43, -.05, .19], [side * .29, -.37, -.43]]);
    outlines.push([[side * .19, -.47, .03], [side * .23, -.73, .06], [side * .29, -.76, .25]]);
    outlines.push([[side * .23, -.73, .06], [side * .16, -.76, .24]]);
  }

  const initialAngle = .68;
  const padHeight = .99;
  const padRadius = 1.18;

  function projection(angle) {
    const cosine = Math.cos(angle);
    const sine = Math.sin(angle);
    return ([x, y, z]) => {
      const depth = z * cosine - x * sine;
      const perspective = 3.9 / (3.9 - depth);
      return [(x * cosine + z * sine) * perspective, (depth * .17 - y) * perspective, depth];
    };
  }

  // Fit the swept silhouette once so the bird keeps its scale through the spin.
  const vertices = [...outlines, ...mesh].flat();
  let halfWidth = padRadius;
  let minY = 0;
  let maxY = padHeight + padRadius * .18;
  for (let step = 0; step < 48; step += 1) {
    const project = projection(turn * step / 48);
    for (const vertex of vertices) {
      const [x, y] = project(vertex);
      halfWidth = Math.max(halfWidth, Math.abs(x));
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
  }

  let width = 0;
  let height = 0;
  let visible = false;
  let frame = null;
  let lastFrame = 0;
  let angle = initialAngle;

  function render() {
    const scale = Math.min((width - 10) / (2 * halfWidth), (height - 8) / (maxY - minY));
    if (scale <= 0) return;
    const cx = width / 2;
    const cy = (height - scale * (minY + maxY)) / 2;
    const worldProject = projection(angle);
    const project = (point) => {
      const [x, y, depth] = worldProject(point);
      return [cx + x * scale, cy + y * scale, depth];
    };

    ink.clearRect(0, 0, width, height);
    ink.lineJoin = "round";
    const pad = cy + padHeight * scale;
    for (const [size, opacity] of [[.92, .38], [padRadius, .18]]) {
      ink.beginPath();
      ink.ellipse(cx, pad, scale * size, scale * size * .18, 0, 0, turn);
      ink.strokeStyle = `rgba(145, 206, 255, ${opacity})`;
      ink.lineWidth = .75;
      ink.stroke();
    }

    for (const [segments, lineWidth, opacities] of [
      [mesh, .67, [.09, .23]],
      [outlines, .92, [.36, .85]],
    ]) {
      const strokes = [new Path2D(), new Path2D()];
      for (const segment of segments) {
        const points = segment.map(project);
        for (let index = 1; index < points.length; index += 1) {
          const [x1, y1, z1] = points[index - 1];
          const [x2, y2, z2] = points[index];
          const stroke = strokes[z1 + z2 < -.1 ? 0 : 1];
          stroke.moveTo(x1, y1);
          stroke.lineTo(x2, y2);
        }
      }
      ink.lineWidth = lineWidth;
      strokes.forEach((stroke, index) => {
        ink.strokeStyle = `rgba(145, 206, 255, ${opacities[index]})`;
        ink.stroke(stroke);
      });
    }

    const eyeSide = Math.sin(angle) > 0 ? -1 : 1;
    const [eyeX, eyeY] = project([eyeSide * .105, .51, .71]);
    ink.fillStyle = "#d6edf9";
    ink.beginPath();
    ink.arc(eyeX, eyeY, .95, 0, turn);
    ink.fill();
  }

  function canAnimate() {
    return visible && width > 0 && height > 0 && !motion.matches;
  }

  function animate(now) {
    frame = null;
    if (!canAnimate()) return;
    const elapsed = lastFrame ? now - lastFrame : 0;
    if (!lastFrame || elapsed >= 32) {
      angle = (angle + Math.min(elapsed, 100) * turn / 16000) % turn;
      lastFrame = now;
      render();
    }
    frame = requestAnimationFrame(animate);
  }

  function syncAnimation() {
    if (visible && width > 0 && height > 0) render();
    if (canAnimate()) {
      frame ??= requestAnimationFrame(animate);
    } else {
      if (frame != null) cancelAnimationFrame(frame);
      frame = null;
      lastFrame = 0;
    }
  }

  new ResizeObserver(([entry]) => {
    ({ width, height } = entry.contentRect);
    const density = Math.min(2, window.devicePixelRatio || 1);
    const pixelWidth = Math.round(width * density);
    const pixelHeight = Math.round(height * density);
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }
    if (width && height) ink.setTransform(pixelWidth / width, 0, 0, pixelHeight / height, 0, 0);
    syncAnimation();
  }).observe(canvas);
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    syncAnimation();
  }).observe(canvas);

  function applyMotionPreference() {
    if (motion.matches) angle = initialAngle;
    syncAnimation();
  }

  motion.addEventListener("change", applyMotionPreference);
  applyMotionPreference();
}

mountTurkeyHologram(document.querySelector(".hero-hologram"));

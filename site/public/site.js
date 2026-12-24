const all = (selector, root = document) => [...root.querySelectorAll(selector)];
const still = matchMedia("(prefers-reduced-motion: reduce)");
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

function press(buttons, active) {
  for (const button of buttons) {
    button.setAttribute("aria-pressed", String(button === active));
  }
}

// Code: colors and a copy button.
const grammars = {
  sh: [
    ["string", /"[^"]*"/],
    ["url", /https?:\/\/\S+/],
    ["flag", /(?<=\s)--?[\w-]+|(?<=\s)--(?=\s)/],
    ["word", /(?<=^|\n)(?:git|cd|npm|npx|export|claude|codex|opencode|agy)\b/],
  ],
  js: [
    ["string", /"[^"]*"/],
    ["note", /\/\/.*/],
    ["word", /\b(?:import|from|export|const)\b/],
    ["flag", /\b\w+(?=:|\()/],
  ],
  prompt: [["url", /https?:\/\/\S+|docs\/\S+\.md/]],
};

function highlight(code) {
  const rules = grammars[code.className];

  if (!rules) {
    return;
  }

  const text = code.textContent;
  const pattern = new RegExp(rules.map(([name, rule]) => `(?<${name}>${rule.source})`).join("|"), "g");
  const parts = [];
  let end = 0;

  for (const match of text.matchAll(pattern)) {
    const span = document.createElement("span");
    span.className = Object.keys(match.groups).find((name) => match.groups[name] !== undefined);
    span.textContent = match[0];
    parts.push(text.slice(end, match.index), span);
    end = match.index + match[0].length;
  }

  code.replaceChildren(...parts, text.slice(end));
}

for (const code of all("pre code")) {
  const button = document.createElement("button");
  const label = code.className === "prompt" ? "Copy prompt" : "Copy";
  button.type = "button";

  if (label === "Copy prompt") {
    button.dataset.pagepulseClick = label;
  }

  button.textContent = label;
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(code.textContent);
      button.textContent = "Copied";
    } catch {
      button.textContent = "Select it";
    }

    await wait(1500);
    button.textContent = label;
  });
  highlight(code);
  code.after(button);
}

// Only code that scrolls sideways has to be reachable with the keyboard.
function reach() {
  for (const code of all("pre code")) {
    if (code.scrollWidth > code.clientWidth) {
      code.tabIndex = 0;
    } else {
      code.removeAttribute("tabindex");
    }
  }
}

// Tabs. Without this script every panel stays open.
for (const root of all(".tabs")) {
  const tabs = all("[role=tab]", root);

  const open = (active) => {
    for (const tab of tabs) {
      tab.setAttribute("aria-selected", String(tab === active));
      tab.tabIndex = tab === active ? 0 : -1;
      document.getElementById(tab.getAttribute("aria-controls")).hidden = tab !== active;
    }

    reach();
  };

  for (const [index, tab] of tabs.entries()) {
    tab.addEventListener("click", () => open(tab));
    tab.addEventListener("keydown", (event) => {
      const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];

      if (step) {
        const next = tabs.at((index + step) % tabs.length);
        open(next);
        next.focus();
      }
    });
  }

  root.classList.add("ready");
  open(tabs[0]);
}

addEventListener("resize", reach);

// The ghost looks at the mouse, or at the cursor in the tour.
const hero = document.querySelector(".hero");
const stage = hero.querySelector(".stage");
const peek = hero.querySelector(".peek");
const hands = hero.querySelector(".hands");
const eyes = peek.querySelector(".look");
let upsideDown = false;

function lookAt(x, y) {
  const box = peek.getBoundingClientRect();
  const dx = x - box.x - box.width / 2;
  const dy = y - box.y - box.height / 3;
  const far = Math.hypot(dx, dy) || 1;
  const step = Math.min(far / 80, 1) * (upsideDown ? -5 : 5);
  eyes.style.transform = `translate(${(dx / far) * step}px, ${(dy / far) * step}px)`;
}

addEventListener("pointermove", (event) => {
  if (!resting()) {
    lookAt(event.clientX, event.clientY);
  }
}, { passive: true });

// The ghost's places, as [x, y, turn, size] from where the CSS puts it.
let place = [0, 0, 0, 1];
let moving = null;
let busy = false;
let perch = "home";

const resting = () => still.matches || hero.classList.contains("paused");
const css = ([x, y, turn, size]) => `translate(${x}px, ${y}px) rotate(${turn}deg) scale(${size})`;

function spot(name) {
  const width = stage.clientWidth;
  const home = width * 0.86 - 118;
  const x = { home: 0, left: width * 0.07 - home, middle: width * 0.45 - 59 - home, top: width * (small.matches ? 0.6 : narrow.matches ? 0.35 : 0.12) - home }[name];

  // Hanging from the top of the page.
  return name === "top" ? [x, hero.getBoundingClientRect().top - stage.getBoundingClientRect().top - 84, 180, 1] : [x, 0, 0, 1];
}

async function move(places, duration, easing = "ease-in-out") {
  moving = peek.animate([place, ...places].map((to) => ({ transform: css(to) })), { duration: resting() ? 0 : duration, easing, fill: "forwards" });
  await moving.finished;
  place = places.at(-1);
  peek.style.transform = css(place);
  moving.cancel();
  moving = null;
}

// A smooth line through the points. The ghost leans into its direction.
function curve(points) {
  const line = [];

  for (let i = 1; i < points.length - 2; i++) {
    const [a, b, c, d] = points.slice(i - 1, i + 3);

    for (let t = 0; t < 1; t += 0.1) {
      line.push([0, 1].map((k) => 0.5 * (2 * b[k] + (c[k] - a[k]) * t + (2 * a[k] - 5 * b[k] + 4 * c[k] - d[k]) * t ** 2 + (3 * b[k] - a[k] - 3 * c[k] + d[k]) * t ** 3)));
    }
  }

  return line.map(([x, y], i) => {
    const [nextX] = line[i + 1] ?? [x];

    return [x, y, Math.max(-24, Math.min(24, (nextX - x) * 0.9)), 0.62];
  });
}

async function duck() {
  hands.classList.add("off");
  await move([[place[0], place[1] + (upsideDown ? -90 : 90), place[2], 1]], 220, "ease-in");
}

async function appear(name) {
  perch = name;
  const to = spot(name);
  upsideDown = name === "top";
  place = [to[0], to[1] + (upsideDown ? -90 : 90), to[2], 1];
  peek.style.transform = css(place);
  hands.style.translate = `${to[0]}px 0`;

  if (!upsideDown) {
    hands.classList.remove("off");
  }

  await move([to], 420, "cubic-bezier(.3, 1.7, .6, 1)");
}

// The places depend on the size of the page, which can change at any time.
function settle() {
  if (!busy) {
    place = spot(perch);
    peek.style.transform = css(place);
    hands.style.translate = `${place[0]}px 0`;
  }
}

async function fly() {
  perch = "home";
  const width = stage.clientWidth;
  const height = Math.min(stage.clientHeight, 560);
  const home = width * 0.86 - 118;
  const [x] = place;
  const at = (part, y) => [width * part - 59 - home, y];
  hands.classList.add("off");
  peek.classList.add("fly");
  await move([[x, 16, 0, 1], [x, -46, 0, 0.62]], 520);
  // It is above the window now, so it can pass in front of it.
  peek.classList.add("front");
  await move(curve([[x, 0], [x, -46], at(0.5, -50), at(0.1, -10), at(0.14, height * 0.36), at(0.45, height * 0.42), at(0.62, height * 0.16), at(0.42, height * 0.05), at(0.3, height * 0.28), at(0.62, height * 0.5), at(0.9, height * 0.2), [0, -46], [0, 0]]), 5200, "linear");
  peek.classList.remove("front");
  await move([[0, 0, 0, 1]], 420, "cubic-bezier(.3, 1.5, .6, 1)");
  peek.classList.remove("fly");
  hands.style.translate = "0 0";
  hands.classList.remove("off");
}

async function play(act) {
  if (busy || resting()) {
    return;
  }

  busy = true;

  if (act === "fly") {
    if (upsideDown) {
      await duck();
      await appear("left");
    }

    await fly();
  } else {
    await duck();
    await appear(act);
  }

  busy = false;
  settle();
}

new ResizeObserver(settle).observe(hero);

// Slow enough to be a surprise and not a distraction.
async function haunt() {
  for (let i = 0; ; i++) {
    await wait(i ? 5000 : 2500);

    if (!document.hidden && scrollY < hero.clientHeight * 0.6) {
      await play(["fly", "left", "top", "middle"][i % 4]);
    }
  }
}

peek.addEventListener("click", () => play("fly"));

// The tour in the hero. The bar in the active button is the clock: when its
// CSS animation ends, the cursor clicks its way to the next page.
const screen = hero.querySelector(".window");
const shots = all(".shot", screen);
const cursor = screen.querySelector(".cursor");
const stops = all(".tour button:not(.pause)");
const pause = hero.querySelector(".pause");
// Where to click for each page, in percent of the picture's width.
const targets = {
  wide: [[8.6, 9.2], [35.6, 27.5], [8.6, 16.6], [8.6, 24]],
  small: [[29.7, 7.7], [38.5, 77.4], [54.4, 7.7], [79, 7.7]],
};
const small = matchMedia("(max-width: 600px)");
let current = 0;
let wanted = 0;

// Changes the button and the picture together, when the picture is ready.
// Returns false when it cannot load and nobody chose another one meanwhile.
async function show(index) {
  const id = ++wanted;

  try {
    await shots[index].querySelector("img").decode();
  } catch {
    return id !== wanted;
  }

  if (id === wanted) {
    current = index;
    press(stops, stops[index]);
    shots.forEach((shot, i) => shot.classList.toggle("on", i === index));
  }

  return true;
}

// Goes to the next picture that loads.
async function showNext() {
  for (let step = 1; step < stops.length; step += 1) {
    if (await show((current + step) % stops.length)) {
      return;
    }
  }
}

function setPaused(paused) {
  hero.classList.toggle("paused", paused);

  if (paused) {
    // A picture that still loads must not change the page now.
    wanted += 1;
    moving?.finish();
    peek.pauseAnimations();
  } else {
    peek.unpauseAnimations();
  }

  pause.setAttribute("aria-label", paused ? "Play the animation" : "Pause the animation");
}

for (const [index, stop] of stops.entries()) {
  stop.addEventListener("click", () => {
    setPaused(true);
    show(index);
  });
  stop.addEventListener("animationend", async () => {
    const next = (index + 1) % stops.length;
    const [x, y] = targets[small.matches ? "small" : "wide"][next];
    const box = screen.getBoundingClientRect();
    cursor.style.translate = `${x}cqw ${y}cqw`;
    lookAt(box.x + (x / 100) * box.width, box.y + (y / 100) * box.width);
    await wait(900);
    cursor.classList.add("click");
    await wait(260);
    cursor.classList.remove("click");

    // Someone may have chosen another page in the meantime.
    if (current === index && !hero.classList.contains("paused")) {
      showNext();
    }
  });
}

pause.addEventListener("click", () => {
  const paused = !hero.classList.contains("paused");
  setPaused(paused);

  if (!paused) {
    showNext();
  }
});

function loadTour() {
  for (const item of all("[data-srcset]", screen)) {
    item.srcset = item.dataset.srcset;
  }

  for (const image of all("[data-src]", screen)) {
    image.src = image.dataset.src;
  }

  hero.classList.add("playing");
  setPaused(still.matches);
  haunt();
}

still.addEventListener("change", () => setPaused(still.matches));

// The first screenshot loads alone. This does not wait for the whole page, because scripts of other servers can be slow.
const first = screen.querySelector("img");

if (first.complete) {
  loadTour();
} else {
  first.addEventListener("load", loadTour, { once: true });
  first.addEventListener("error", loadTour, { once: true });
}

// Features: point at the part of the dashboard that shows each one.
const features = all(".features button");
const viewer = document.querySelector(".viewer");
const pan = viewer.querySelector(".pan");
const mark = viewer.querySelector(".spot");
const narrow = matchMedia("(max-width: 960px)");
let feature = features[0];

const detail = document.querySelector(".detail");
const wire = detail.querySelector(".wire");
let wiredUntil = 0;
let redraw = 0;

// Lines between the points, with round corners.
function route(points) {
  let d = `M${points[0]}`;

  for (let i = 1; i < points.length - 1; i++) {
    const [before, corner, after] = points.slice(i - 1, i + 2);
    const near = ([x, y]) => {
      const length = Math.hypot(x - corner[0], y - corner[1]) || 1;
      const part = Math.min(12, length / 2) / length;

      return [corner[0] + (x - corner[0]) * part, corner[1] + (y - corner[1]) * part];
    };
    d += `L${near(before)}Q${corner} ${near(after)}`;
  }

  return `${d}L${points.at(-1)}`;
}

// Draws the line from the feature to its part of the picture.
function connect() {
  const base = detail.getBoundingClientRect();
  const from = feature.getBoundingClientRect();
  const to = mark.getBoundingClientRect();
  const frame = viewer.getBoundingClientRect();
  const start = [from.right - base.x, from.y + from.height / 2 - base.y];
  const gap = (from.right + frame.x) / 2 - base.x;
  let points = [start, [gap, start[1]], [gap, to.y + to.height / 2 - base.y], [to.x - base.x, to.y + to.height / 2 - base.y]];

  // A part on the right side: go around the picture and not across it.
  if (to.x > frame.x + frame.width / 2) {
    const above = to.bottom < frame.y + frame.height / 2;
    const x = to.x + to.width / 2 - base.x;
    const y = (above ? frame.y - 16 : frame.bottom + 16) - base.y;
    points = [start, [gap, start[1]], [gap, y], [x, y], [x, (above ? to.y : to.bottom) - base.y]];
  }

  const d = route(points);

  for (const path of wire.querySelectorAll("path")) {
    path.setAttribute("d", d);
  }

  wire.querySelectorAll("circle").forEach((dot, i) => {
    const [x, y] = points.at(-i);
    dot.setAttribute("cx", x);
    dot.setAttribute("cy", y);
  });

  // The picture and the highlight slide for a moment, and the line follows.
  if (performance.now() < wiredUntil) {
    redraw = requestAnimationFrame(connect);
  }
}

function point() {
  const [width, height] = narrow.matches ? [390, 2545] : [960, 1260];
  const [x, y, w, h] = (narrow.matches ? feature.dataset.small : feature.dataset.wide).split(" ").map(Number);
  // Shrink the picture when the part is taller than the viewer.
  const zoom = Math.min(1, viewer.clientHeight / ((h + 24) * pan.clientWidth / width));
  const scale = zoom * pan.clientWidth / width;
  const room = viewer.clientHeight / scale;
  const top = y + h / 2 - room / 2;
  const left = pan.clientWidth * (1 - zoom) / 2;
  mark.style.left = `${(x / width) * 100}%`;
  mark.style.top = `${(y / height) * 100}%`;
  mark.style.width = `${(w / width) * 100}%`;
  mark.style.height = `${(h / height) * 100}%`;
  pan.style.transform = `translate(${left}px, ${-Math.max(0, Math.min(top, height - room)) * scale}px) scale(${zoom})`;
  press(features, feature);
  detail.classList.toggle("wired", !narrow.matches);
  cancelAnimationFrame(redraw);

  if (!narrow.matches) {
    wiredUntil = performance.now() + 700;
    connect();
  }
}

for (const button of features) {
  const choose = () => {
    feature = button;
    point();
  };

  button.disabled = false;
  button.addEventListener("click", choose);
  button.addEventListener("focus", choose);
  button.addEventListener("pointerenter", (event) => {
    if (event.pointerType === "mouse") {
      choose();
    }
  });
}

viewer.classList.add("ready");
new ResizeObserver(point).observe(viewer);

// 10,000 errors, counted up.
const storm = document.querySelector(".free figure");
const counter = storm.querySelector("output");
let run = 0;

function breakIt() {
  if (still.matches) {
    return;
  }

  const id = ++run;
  const start = performance.now();
  storm.classList.add("running");

  const tick = (now) => {
    if (id !== run) {
      return;
    }

    const part = Math.min(Math.max(now - start, 0) / 1600, 1);
    counter.textContent = Math.round(part * 10000).toLocaleString("en-US");
    storm.style.setProperty("--part", String(part));

    if (part < 1) {
      requestAnimationFrame(tick);
    } else {
      storm.classList.remove("running");
    }
  };

  requestAnimationFrame(tick);
}

const again = storm.querySelector(".again");
again.addEventListener("click", breakIt);

function allowStorm() {
  again.hidden = still.matches;

  if (still.matches) {
    run++;
    counter.textContent = "10,000";
    storm.style.setProperty("--part", "1");
    storm.classList.remove("running");
  }
}

allowStorm();
still.addEventListener("change", allowStorm);
new IntersectionObserver(([entry], observer) => {
  if (entry.isIntersecting) {
    observer.disconnect();
    breakIt();
  }
}, { threshold: 0.5 }).observe(storm);

// The ghost thinks about the open question, gives the short answer, and then
// wonders if there is another one.
const answer = document.querySelector(".answer");
const drawing = answer.querySelector("svg");
const questions = all(".faq details");
let thought = 0;
let seen = false;
// Only the pause button stops this ghost. Choosing a page in the tour does not.
let stopped = false;

const quiet = () => stopped || still.matches;

function say(text, thinks) {
  answer.querySelector(".say").textContent = text;
  answer.classList.toggle("thinks", thinks);
  answer.classList.remove("pop");
  // Reading the size makes the browser start the animation again.
  answer.getBoundingClientRect();
  answer.classList.toggle("pop", !quiet());
}

async function reply(question) {
  const id = ++thought;

  if (!quiet()) {
    say("Hmm…", true);
    await wait(1300);
  }

  if (id !== thought) {
    return;
  }

  answer.querySelector(".gaze").style.transform = `translate(5px, ${questions.indexOf(question) * 2.5 - 5}px)`;
  say(question.dataset.say, false);
  await wait(6000);

  if (id === thought && !quiet()) {
    say("Anything else?", true);
  }
}

function liven() {
  const live = seen && !quiet();
  answer.classList.toggle("live", live);

  if (live) {
    drawing.unpauseAnimations();
  } else {
    drawing.pauseAnimations();
  }
}

// null means that the ghost still has to look which question is open.
let answered = null;

function follow() {
  const open = questions.find((question) => question.open);

  if (open === answered) {
    return;
  }

  if (!seen) {
    thought += 1;
    answered = null;

    return;
  }

  answered = open;

  if (open) {
    reply(open);
  } else {
    thought += 1;
    say("Anything else?", true);
  }
}

for (const question of questions) {
  question.addEventListener("toggle", follow);
}

for (const tail of drawing.querySelectorAll("animate")) {
  tail.beginElement();
}

pause.addEventListener("click", () => {
  stopped = hero.classList.contains("paused");
  liven();
});
still.addEventListener("change", liven);
new IntersectionObserver(([entry]) => {
  seen = entry.isIntersecting;
  liven();
  follow();
}, { threshold: 0.4 }).observe(answer);
liven();

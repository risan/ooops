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
    ["word", /\b(?:import|from)\b/],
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
const peek = document.querySelector(".peek");
const eyes = peek.querySelector(".look");

function lookAt(x, y) {
  const box = peek.getBoundingClientRect();
  const dx = x - box.x - box.width / 2;
  const dy = y - box.y - box.height / 3;
  const far = Math.hypot(dx, dy) || 1;
  const reachBy = Math.min(far / 80, 1) * 2.2;
  eyes.style.transform = `translate(${(dx / far) * reachBy}px, ${(dy / far) * reachBy}px)`;
}

addEventListener("pointermove", (event) => {
  if (!still.matches) {
    lookAt(event.clientX, event.clientY);
  }
}, { passive: true });

peek.addEventListener("click", async () => {
  if (!still.matches) {
    peek.classList.add("hide");
    await wait(700);
    peek.classList.remove("hide");
  }
});

// The tour in the hero. The bar in the active button is the clock: when its
// CSS animation ends, the cursor clicks its way to the next page.
const hero = document.querySelector(".hero");
const screen = hero.querySelector(".window");
const shots = all(".shot", screen);
const cursor = screen.querySelector(".cursor");
const stops = all(".tour button:not(.pause)");
const pause = hero.querySelector(".pause");
// Where to click for each page, in percent of the picture's width.
const targets = {
  wide: [[8.6, 9.2], [35.6, 22.5], [8.6, 16.6], [8.6, 24]],
  small: [[29.7, 7.7], [38.5, 127], [54.4, 7.7], [79, 7.7]],
};
const small = matchMedia("(max-width: 600px)");
let current = 0;

function show(index) {
  current = index;
  press(stops, stops[index]);
  shots.forEach((shot, i) => shot.classList.toggle("on", i === index));
}

function setPaused(paused) {
  hero.classList.toggle("paused", paused);
  pause.setAttribute("aria-label", paused ? "Play the animation" : "Pause the animation");
}

for (const [index, stop] of stops.entries()) {
  stop.addEventListener("click", () => {
    show(index);
    setPaused(true);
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
      show(next);
    }
  });
}

pause.addEventListener("click", () => {
  const paused = !hero.classList.contains("paused");
  setPaused(paused);

  if (!paused) {
    show((current + 1) % stops.length);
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
}

still.addEventListener("change", () => setPaused(still.matches));

if (document.readyState === "complete") {
  loadTour();
} else {
  addEventListener("load", loadTour);
}

// Features: point at the part of the dashboard that shows each one.
const features = all(".features button");
const viewer = document.querySelector(".viewer");
const pan = viewer.querySelector(".pan");
const spot = viewer.querySelector(".spot");
const narrow = matchMedia("(max-width: 960px)");
let feature = features[0];

function point() {
  const [width, height] = narrow.matches ? [390, 2484] : [960, 1260];
  const [x, y, w, h] = (narrow.matches ? feature.dataset.small : feature.dataset.wide).split(" ").map(Number);
  // Shrink the picture when the part is taller than the viewer.
  const zoom = Math.min(1, viewer.clientHeight / ((h + 24) * pan.clientWidth / width));
  const scale = zoom * pan.clientWidth / width;
  const room = viewer.clientHeight / scale;
  const top = y + h / 2 - room / 2;
  const left = pan.clientWidth * (1 - zoom) / 2;
  spot.style.left = `${(x / width) * 100}%`;
  spot.style.top = `${(y / height) * 100}%`;
  spot.style.width = `${(w / width) * 100}%`;
  spot.style.height = `${(h / height) * 100}%`;
  pan.style.transform = `translate(${left}px, ${-Math.max(0, Math.min(top, height - room)) * scale}px) scale(${zoom})`;
  press(features, feature);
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

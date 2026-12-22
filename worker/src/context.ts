type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}

function agent(sample: unknown): string {
  const ua = fields(sample).user_agent;

  return typeof ua === "string" ? ua.slice(0, 300) : "";
}

export function botName(sample: unknown): string | undefined {
  const ua = agent(sample);
  const match = ua.match(/[a-z0-9_-]*(?:bot|spider|crawler)[a-z0-9_-]*|headlesschrome|lighthouse|facebookexternalhit/i);

  return match?.[0];
}

function browser(ua: string) {
  for (const [name, pattern] of [
    ["Edge", /Edg(?:A|iOS)?\/([\d.]+)/],
    ["Opera", /OPR\/([\d.]+)/],
    ["Firefox", /(?:Firefox|FxiOS)\/([\d.]+)/],
    ["Chrome", /(?:Chrome|CriOS)\/([\d.]+)/],
    ["Safari", /Version\/([\d.]+).*Safari/],
    ["Node.js", /Node\.js\/([\d.]+)/],
  ] as const) {
    const match = ua.match(pattern);

    if (match) {
      return name + " " + match[1];
    }
  }

  return undefined;
}

function system(ua: string) {
  const match = ua.match(/(Android|CPU (?:iPhone )?OS|Mac OS X|Windows NT) ([\d._]+)/);

  if (match) {
    const name = match[1]!.replace(/^CPU .*OS$/, "iOS").replace("Mac OS X", "macOS");

    return name + " " + match[2]!.replaceAll("_", ".");
  }

  return ua.match(/Linux|Windows|Android|CrOS|macOS/)?.[0];
}

function dimensions(value: unknown) {
  if (Array.isArray(value) && value.length === 2 && value.every(n => Number.isInteger(n) && n > 0 && n <= 100000)) {
    return value.join(" × ");
  }

  return undefined;
}

export function diagnostics(sample: unknown) {
  const ua = agent(sample);
  const bot = botName(sample);
  const display = fields(fields(sample).display);
  const trail = fields(sample).breadcrumbs;
  const device = /iPad|Tablet|Android(?!.*Mobile)/i.test(ua) ? "Tablet"
    : /iPhone|Mobile/i.test(ua) ? "Mobile"
    : /Windows|Macintosh|X11|CrOS/.test(ua) ? "Desktop" : undefined;
  const context = {
    bot, browser: browser(ua), os: system(ua), device: bot ? undefined : device,
    viewport: dimensions(display.viewport), screen: dimensions(display.screen),
  };
  const breadcrumbs = [];

  if (Array.isArray(trail)) {
    for (const value of trail.slice(-15)) {
      const { ts, category, message } = fields(value);

      if (typeof ts === "number" && Number.isSafeInteger(ts) && ts >= 0 && ts < 8640000000000000 &&
        typeof category === "string" && typeof message === "string") {
        breadcrumbs.push({ ts, category: category.slice(0, 24), message: message.slice(0, 160) });
      }
    }
  }

  return {
    ...(Object.values(context).some(Boolean) && { context }),
    ...(breadcrumbs.length && { breadcrumbs }),
  };
}

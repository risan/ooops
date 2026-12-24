export function when(ms) {
  if (!ms) {
    return "never";
  }

  return new Date(ms).toLocaleString();
}

export function ago(ms) {
  const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));

  if (seconds < 60) {
    return `${seconds}s ago`;
  }

  if (seconds < 3600) {
    return `${Math.round(seconds / 60)}m ago`;
  }

  if (seconds < 86400) {
    return `${Math.round(seconds / 3600)}h ago`;
  }

  return `${Math.round(seconds / 86400)}d ago`;
}

// Minutes between two runs, in the biggest unit that fits.
export function interval(minutes) {
  const [size, name] = [
    [1440, "day"],
    [60, "hour"],
    [1, "minute"],
  ].find(([unit]) => minutes % unit === 0);
  const count = minutes / size;

  return count === 1 ? "every " + name : `every ${count} ${name}s`;
}

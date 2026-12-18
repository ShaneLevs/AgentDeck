// 时长展示：自动在 ms / s / min 之间换算，最多保留一位小数并去掉 .0。
// 59.95s 起提前进位到 min，避免出现「60s」或「60.0s」。
export function formatDuration(ms) {
  const value = Math.max(0, Math.round(Number(ms) || 0));
  if (value < 1000) return `${value}ms`;
  const seconds = value / 1000;
  if (seconds < 59.95) return `${seconds.toFixed(1).replace(/\.0$/, "")}s`;
  return `${(value / 60000).toFixed(1).replace(/\.0$/, "")}min`;
}

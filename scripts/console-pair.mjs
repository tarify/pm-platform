#!/usr/bin/env node
/**
 * Issues a one-time console pairing code from an authenticated local shell.
 *
 * The owner token is read from PM_LOCAL_OWNER_TOKEN and is never printed. The
 * pairing code itself expires in five minutes and can be exchanged exactly once
 * from a loopback browser.
 */
const token = process.env.PM_LOCAL_OWNER_TOKEN ?? "";
const baseUrl = (
  process.env.PM_API_BASE_URL ??
  `http://127.0.0.1:${process.env.PM_PORT ?? "3000"}`
).replace(/\/+$/u, "");

if (!/^[A-Za-z0-9_-]{32,200}$/u.test(token)) {
  console.error(
    "PM_LOCAL_OWNER_TOKEN must be set to the local owner token (32-200 URL-safe characters).",
  );
  process.exit(1);
}

let response;
try {
  response = await fetch(`${baseUrl}/v1/console-pairings`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ label: "console-pair script" }),
  });
} catch {
  console.error(`无法访问 ${baseUrl}，请确认本地服务已启动。`);
  process.exit(1);
}

const text = await response.text();
if (!response.ok) {
  console.error(`签发配对码失败：HTTP ${String(response.status)}。`);
  process.exit(1);
}

let payload;
try {
  payload = JSON.parse(text);
} catch {
  console.error("服务返回了无法解析的响应，请确认该地址是 PM Platform。");
  process.exit(1);
}

console.log("");
console.log("  在浏览器打开控制台，输入下面的 8 位配对码（5 分钟内有效，仅可使用一次）：");
console.log("");
console.log(`    ${payload.code}`);
console.log("");
console.log(`  或直接打开：${payload.consoleUrl}`);
console.log("");

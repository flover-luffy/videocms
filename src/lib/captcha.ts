import { randomInt, timingSafeEqual } from "node:crypto";
import { cacheManager } from "@/lib/cache";

const CAPTCHA_TTL_SECONDS = 5 * 60;

/**
 * 分布式验证码存储（Redis 优先，无 Redis 时回退至进程内存；受保护命名空间，不被业务清缓存清空）
 */
const captchaStore = cacheManager.getCache<{ answer: string }>(
  "captcha-answers",
  5000,
  CAPTCHA_TTL_SECONDS,
  { protected: true },
);

/**
 * 一次性消费占坑表（防止同一 captchaId 在并发请求下被重复校验通过）
 */
const captchaConsumedStore = cacheManager.getCache<{ used: true }>(
  "captcha-consumed",
  5000,
  CAPTCHA_TTL_SECONDS,
  { protected: true },
);

interface CaptchaResult {
  text: string; // 验证码文本
  data: string; // SVG 字符串（纯矢量 <path>，无明文 <text>）
}

type PathCommand =
  | { op: "M" | "L"; pts: [number, number] }
  | { op: "C"; pts: [number, number, number, number, number, number] }
  | { op: "Z" };

/**
 * 0-9 矢量轮廓路径定义（归一化坐标：宽度 0..14，高度 0..22）
 * 渲染时对每个控制点施加随机抖动、缩放、斜切和旋转，输出纯绝对坐标 <path>，
 * 避免明文 <text> 或固定 path 模板被正则直接提取。
 */
const DIGIT_GLYPHS: Record<string, PathCommand[]> = {
  "0": [
    { op: "M", pts: [7, 1] },
    { op: "C", pts: [12, 1, 13, 5, 13, 11] },
    { op: "C", pts: [13, 17, 12, 21, 7, 21] },
    { op: "C", pts: [2, 21, 1, 17, 1, 11] },
    { op: "C", pts: [1, 5, 2, 1, 7, 1] },
    { op: "Z" },
  ],
  "1": [
    { op: "M", pts: [3, 5] },
    { op: "L", pts: [7, 1] },
    { op: "L", pts: [7, 21] },
    { op: "M", pts: [3, 21] },
    { op: "L", pts: [11, 21] },
  ],
  "2": [
    { op: "M", pts: [2, 6] },
    { op: "C", pts: [2, 1, 12, 1, 12, 6] },
    { op: "C", pts: [12, 10, 6, 14, 2, 21] },
    { op: "L", pts: [13, 21] },
  ],
  "3": [
    { op: "M", pts: [2, 4] },
    { op: "C", pts: [4, 1, 12, 1, 12, 6] },
    { op: "C", pts: [12, 9, 9, 11, 6, 11] },
    { op: "C", pts: [10, 11, 13, 13, 13, 17] },
    { op: "C", pts: [13, 21, 4, 22, 2, 18] },
  ],
  "4": [
    { op: "M", pts: [10, 21] },
    { op: "L", pts: [10, 1] },
    { op: "L", pts: [1, 14] },
    { op: "L", pts: [13, 14] },
  ],
  "5": [
    { op: "M", pts: [12, 1] },
    { op: "L", pts: [3, 1] },
    { op: "L", pts: [2, 10] },
    { op: "C", pts: [6, 8, 13, 9, 13, 15] },
    { op: "C", pts: [13, 20, 7, 22, 2, 19] },
  ],
  "6": [
    { op: "M", pts: [11, 2] },
    { op: "C", pts: [5, 1, 2, 6, 2, 13] },
    { op: "C", pts: [2, 19, 5, 21, 8, 21] },
    { op: "C", pts: [12, 21, 13, 18, 13, 15] },
    { op: "C", pts: [13, 11, 10, 9, 7, 9] },
    { op: "C", pts: [4, 9, 2, 11, 2, 14] },
  ],
  "7": [
    { op: "M", pts: [1, 2] },
    { op: "L", pts: [13, 2] },
    { op: "L", pts: [5, 21] },
  ],
  "8": [
    { op: "M", pts: [7, 10] },
    { op: "C", pts: [3, 10, 2, 7, 2, 5] },
    { op: "C", pts: [2, 2, 4, 1, 7, 1] },
    { op: "C", pts: [10, 1, 12, 2, 12, 5] },
    { op: "C", pts: [12, 7, 11, 10, 7, 10] },
    { op: "C", pts: [3, 10, 1, 13, 1, 16] },
    { op: "C", pts: [1, 20, 4, 21, 7, 21] },
    { op: "C", pts: [10, 21, 13, 20, 13, 16] },
    { op: "C", pts: [13, 13, 11, 10, 7, 10] },
  ],
  "9": [
    { op: "M", pts: [12, 8] },
    { op: "C", pts: [12, 11, 9, 13, 6, 13] },
    { op: "C", pts: [3, 13, 1, 10, 1, 7] },
    { op: "C", pts: [1, 3, 4, 1, 7, 1] },
    { op: "C", pts: [11, 1, 12, 4, 12, 9] },
    { op: "C", pts: [12, 16, 10, 21, 3, 20] },
  ],
};

function randomFloat(min: number, max: number): number {
  const scale = 10000;
  return min + (randomInt(scale) / scale) * (max - min);
}

function fmt(n: number): string {
  return n.toFixed(1);
}

function renderDigitAsPath(
  digit: string,
  originX: number,
  originY: number,
  color: string,
): string {
  const commands = DIGIT_GLYPHS[digit];
  if (!commands) return "";

  const scaleX = randomFloat(0.82, 1.04);
  const scaleY = randomFloat(0.88, 1.08);
  const angleRad = (randomFloat(-16, 16) * Math.PI) / 180;
  const skewX = randomFloat(-0.14, 0.14);
  const cos = Math.cos(angleRad);
  const sin = Math.sin(angleRad);
  const cx = 7;
  const cy = 11;

  const transformPoint = (px: number, py: number): [number, number] => {
    const jx = px + randomFloat(-0.55, 0.55) - cx;
    const jy = py + randomFloat(-0.55, 0.55) - cy;
    const sx = jx * scaleX + jy * skewX;
    const sy = jy * scaleY;
    const rx = sx * cos - sy * sin + originX + cx;
    const ry = sx * sin + sy * cos + originY + cy;
    return [rx, ry];
  };

  const segments: string[] = [];
  for (const cmd of commands) {
    if (cmd.op === "Z") {
      segments.push("Z");
    } else if (cmd.op === "M" || cmd.op === "L") {
      const [tx, ty] = transformPoint(cmd.pts[0], cmd.pts[1]);
      segments.push(`${cmd.op}${fmt(tx)} ${fmt(ty)}`);
    } else if (cmd.op === "C") {
      const [x1, y1] = transformPoint(cmd.pts[0], cmd.pts[1]);
      const [x2, y2] = transformPoint(cmd.pts[2], cmd.pts[3]);
      const [x3, y3] = transformPoint(cmd.pts[4], cmd.pts[5]);
      segments.push(
        `C${fmt(x1)} ${fmt(y1)} ${fmt(x2)} ${fmt(y2)} ${fmt(x3)} ${fmt(y3)}`,
      );
    }
  }

  const strokeWidth = fmt(randomFloat(2.0, 2.6));
  return `<path d="${segments.join(" ")}" fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" />`;
}

/**
 * 生成 6 位数字图形验证码及纯矢量 <path> SVG（无明文 <text>）
 */
export function generateCaptcha(
  width: number = 140,
  height: number = 44,
): CaptchaResult {
  const chars = "0123456789";
  let text = "";
  for (let i = 0; i < 6; i++) {
    text += chars[randomInt(chars.length)];
  }

  const parts: string[] = [
    `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">`,
  ];

  // 背景噪声点
  for (let i = 0; i < 36; i++) {
    const x = fmt(randomFloat(0, width));
    const y = fmt(randomFloat(0, height));
    const r = fmt(randomFloat(0.7, 1.5));
    parts.push(
      `<circle cx="${x}" cy="${y}" r="${r}" fill="#3b82f6" fill-opacity="0.25" />`,
    );
  }

  // 干扰贝塞尔曲线（与字符同为 <path> 元素，增加自动化分离难度）
  for (let i = 0; i < 4; i++) {
    const x0 = fmt(randomFloat(0, width * 0.25));
    const y0 = fmt(randomFloat(2, height - 2));
    const cx1 = fmt(randomFloat(width * 0.2, width * 0.5));
    const cy1 = fmt(randomFloat(0, height));
    const cx2 = fmt(randomFloat(width * 0.5, width * 0.8));
    const cy2 = fmt(randomFloat(0, height));
    const x1 = fmt(randomFloat(width * 0.75, width));
    const y1 = fmt(randomFloat(2, height - 2));
    parts.push(
      `<path d="M${x0} ${y0} C${cx1} ${cy1} ${cx2} ${cy2} ${x1} ${y1}" fill="none" stroke="#60a5fa" stroke-opacity="0.32" stroke-width="${fmt(randomFloat(1.0, 1.6))}" />`,
    );
  }

  // 绘制纯矢量路径数字（分散排列并带随机扰动与旋转）
  const colors = ["#ffffff", "#93c5fd", "#bfdbfe", "#e2e8f0"];
  const usableWidth = width - 16;
  const step = usableWidth / text.length;
  for (let i = 0; i < text.length; i++) {
    const originX = 6 + step * i + randomFloat(0, Math.max(1, step - 14));
    const originY = (height - 22) / 2 + randomFloat(-3.5, 3.5);
    const color = colors[randomInt(colors.length)];
    parts.push(renderDigitAsPath(text[i], originX, originY, color));
  }

  parts.push("</svg>");

  return { text, data: parts.join("") };
}

/**
 * 存入验证码答案（分布式持久化）
 */
export async function setCaptcha(captchaId: string, text: string): Promise<void> {
  await captchaStore.set(captchaId, { answer: text }, CAPTCHA_TTL_SECONDS);
}

/**
 * 校验验证码并原子一次性消费（防止并发重放同一 captchaId）
 */
export async function validateCaptcha(
  captchaId: string,
  userInput: string,
): Promise<boolean> {
  if (!captchaId || !userInput) return false;

  // 原子占坑确保同一个 captchaId 最多只允许校验一次
  let claimed = false;
  try {
    claimed = await captchaConsumedStore.setIfAbsent(
      captchaId,
      { used: true },
      CAPTCHA_TTL_SECONDS,
    );
  } catch {
    return false;
  }

  if (!claimed) {
    return false;
  }

  const record = await captchaStore.get(captchaId);
  await captchaStore.delete(captchaId);

  if (!record?.answer) {
    return false;
  }

  const answer = record.answer;
  const input = userInput.trim();
  const answerBuffer = Buffer.from(answer, "utf8");
  const inputBuffer = Buffer.from(
    input.padEnd(answer.length, "\0").slice(0, answer.length),
    "utf8",
  );

  return (
    input.length === answer.length &&
    timingSafeEqual(answerBuffer, inputBuffer)
  );
}

/**
 * 路径清理工具 - 深度防护
 * 防止路径遍历、规范化旁路、Unicode 编码攻击等
 */
import { AppError } from "./errors";

/**
 * 路径验证和清理的核心类
 */
export class PathValidator {
  // 允许的最大路径长度
  private static readonly MAX_PATH_LENGTH = 1000;

  // 允许的安全字符集（支持中文及其他语言的 Unicode，排除特殊的 shell/控制字符）
  // 配合下方的 blacklist 机制提供纵深防御
  private static readonly SAFE_CHAR_PATTERN = /^[^\x00-\x1F\x7F*?|<>"$\\]+$/;

  /**
   * 清理和验证路径（防止路径遍历）
   * @param path 原始路径
   * @param basePath 基路径（可选的白名单检查）
   * @returns 清理后的路径
   * @throws 如果路径包含危险字符或试图逃逸基路径
   */
  static sanitizePath(path: string, basePath?: string): string {
    if (!path || typeof path !== "string") {
      throw AppError.badRequest("路径参数无效：必须是非空字符串");
    }

    // ✅ 1. 长度检查
    if (path.length > this.MAX_PATH_LENGTH) {
      throw AppError.badRequest(`路径长度超限：最大允许 ${this.MAX_PATH_LENGTH} 字符，实际 ${path.length} 字符`);
    }

    // ✅ 2. 递归解码直到不再变化（防止 %25 = % 的双重/多重编码攻击）
    let decoded = path;
    let previousDecoded = "";
    let iterations = 0;
    const maxIterations = 5;

    while (decoded !== previousDecoded && iterations < maxIterations) {
      previousDecoded = decoded;
      try {
        decoded = decodeURIComponent(decoded);
      } catch {
        // 含非法 percent-encoding 序列，直接拒绝避免被下游再次解码绕过
        throw AppError.badRequest("路径包含无效的 URL 编码序列");
      }
      iterations++;
    }

    // 达到迭代上限后仍存在可继续解码的内容，判定为恶意多重编码
    if (decoded !== previousDecoded) {
      throw AppError.badRequest("路径包含过深的多重 URL 编码");
    }

    // 禁止解码后仍残留可能触发遍历或分隔符绕过的编码序列
    if (/%(?:2e|2f|5c|00|25)/i.test(decoded)) {
      throw AppError.badRequest("路径包含非法的残留编码序列");
    }

    // ✅ 3. Unicode 规范化（防止规范化旁路）
    decoded = decoded.normalize("NFC");

    // ✅ 4. 规范化路径分隔符
    const normalized = decoded
      .replace(/\\/g, "/") // 反斜杠转正斜杠（Windows）
      .replace(/\/+/g, "/") // 多个连续斜杠合并为单个
      .replace(/^\/+/, "/") // 开头多个斜杠规范化为单个
      .replace(/\/$/, ""); // 移除末尾斜杠

    // ✅ 5. 分解路径为组件，逐级验证
    const parts = normalized.split("/").filter((p) => p.length > 0);

    const safeParts: string[] = [];

    for (const part of parts) {
      // ❌ 拒绝当前目录或父目录引用
      if (part === "." || part === "..") {
        throw AppError.badRequest(`路径遍历攻击检测：路径中包含 "${part}"`);
      }

      if (part === "") {
        continue;
      }

      // ❌ 拒绝包含空字符（null byte injection）
      if (part.includes("\x00")) {
        throw AppError.badRequest("路径包含空字节（null byte）：可能存在注入攻击");
      }

      // ❌ 拒绝包含特殊 shell 字符
      const forbiddenChars = ["*", "?", "|", "<", ">", '"'];
      if (forbiddenChars.some((char) => part.includes(char))) {
        throw AppError.badRequest(`路径包含非法字符：${part}`);
      }

      // ❌ 拒绝 Windows ADS (Alternate Data Streams) 攻击
      if (part.includes(":") || part.startsWith("$")) {
        throw AppError.badRequest(`Windows ADS 攻击检测：路径段 "${part}" 包含危险字符`);
      }

      // ❌ 白名单强制检查：拒绝包含不安全字符的路径段
      if (!this.SAFE_CHAR_PATTERN.test(part)) {
        throw AppError.badRequest(`路径段包含不安全字符：${part}`);
      }

      safeParts.push(part);
    }

    // ✅ 6. 重组路径
    const result = "/" + safeParts.join("/");

    // ✅ 7. 基路径检查（可选的白名单验证，防止前缀碰撞如 /movies-private 逃逸 /movies）
    if (basePath) {
      const cleanBase = basePath.replace(/\/+$/, "") || "/";
      if (
        cleanBase !== "/" &&
        result !== cleanBase &&
        !result.startsWith(`${cleanBase}/`)
      ) {
        throw AppError.badRequest(
          `路径安全检查失败：路径 "${result}" 试图逃逸基准目录 "${basePath}"`,
        );
      }
    }

    return result;
  }

  /**
   * 检查路径是否安全（不修改，仅验证）
   */
  static isPathSafe(path: string): boolean {
    try {
      this.sanitizePath(path);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 解析路径为目录和文件名
   */
  static parsePath(path: string): { dir: string; file: string } {
    const sanitized = this.sanitizePath(path);
    const lastSlash = sanitized.lastIndexOf("/");

    if (lastSlash === -1 || lastSlash === 0) {
      return {
        dir: "/",
        file: sanitized.replace(/^\//, ""),
      };
    }

    return {
      dir: sanitized.slice(0, lastSlash),
      file: sanitized.slice(lastSlash + 1),
    };
  }
}

// ✅ 导出供全局使用
/**
 * 清理 URL 路径
 */
export function sanitizePath(path: string): string {
  return PathValidator.sanitizePath(path);
}

/**
 * 检查路径是否安全
 */
export function isPathSafe(path: string): boolean {
  return PathValidator.isPathSafe(path);
}

/**
 * 校验远端（OpenList）返回的文件/目录名是否安全，防止路径分隔符、遍历段和控制字符注入
 */
export function isSafeRemoteFileName(name: string): boolean {
  if (typeof name !== "string") return false;
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return false;
  if (trimmed === "." || trimmed === "..") return false;
  if (name.includes("/") || name.includes("\\") || name.includes("..")) {
    return false;
  }
  if (/[\x00-\x1F\x7F]/.test(name)) {
    return false;
  }
  return true;
}

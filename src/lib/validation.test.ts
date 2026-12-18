import { describe, it, expect } from "vitest";
import {
  RegisterSchema,
  LoginSchema,
  ForgotPasswordSchema,
  parsePositiveIntId,
} from "./validation";

describe("Validation Schemas", () => {
  describe("LoginSchema", () => {
    it("should validate a correct email and simple password", () => {
      // 验证我们刚刚修复的 Bug: LoginSchema 应该能接受历史弱密码进行登录校验，而不是在 Zod 层拦截
      const result = LoginSchema.safeParse({
        email: "test@example.com",
        password: "short", // 即使密码很弱也应该能过 Schema (为了兼容历史账号登录)
      });
      expect(result.success).toBe(true);
    });

    it("should trim and lowercase email", () => {
      const result = LoginSchema.safeParse({
        email: "  Alice.Admin@Example.COM  ",
        password: "short",
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.email).toBe("alice.admin@example.com");
      }
    });

    it("should reject invalid emails", () => {
      const result = LoginSchema.safeParse({
        email: "not-an-email",
        password: "password123",
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].message).toBe("无效的邮箱格式");
      }
    });

    it("should reject empty passwords", () => {
      const result = LoginSchema.safeParse({
        email: "test@example.com",
        password: "",
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].message).toBe("密码不能为空");
      }
    });
  });

  describe("RegisterSchema", () => {
    it("should reject weak passwords", () => {
      const result = RegisterSchema.safeParse({
        email: "test@test.com",
        code: "123456",
        password: "weakpassword", // 缺少大写、数字、特殊符号，且可能不够长
      });
      expect(result.success).toBe(false);
    });

    it("should reject missing auth code", () => {
      const result = RegisterSchema.safeParse({
        email: "test@test.com",
        password: "StrongPassword123!",
      }); // 缺少 code
      expect(result.success).toBe(false);
    });

    it("should reject non-digit 6-char code", () => {
      const result = RegisterSchema.safeParse({
        email: "test@test.com",
        code: "12ab56",
        password: "SuperSecurePassword123#",
      });
      expect(result.success).toBe(false);
    });

    it("should validate and normalize a correct registration payload", () => {
      const result = RegisterSchema.safeParse({
        email: "  NewUser@Example.COM ",
        code: "654321",
        password: "SuperSecurePassword123#",
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.email).toBe("newuser@example.com");
      }
    });
  });

  describe("ForgotPasswordSchema", () => {
    it("should trim and lowercase email", () => {
      const result = ForgotPasswordSchema.safeParse({
        email: "  Bob@Example.ORG ",
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.email).toBe("bob@example.org");
      }
    });
  });

  describe("parsePositiveIntId", () => {
    it("should accept strict positive integers", () => {
      expect(parsePositiveIntId("1")).toBe(1);
      expect(parsePositiveIntId("42")).toBe(42);
      expect(parsePositiveIntId(99)).toBe(99);
    });

    it("should reject suffixed, negative, zero, or overflowing IDs", () => {
      expect(parsePositiveIntId("1.png")).toBeNull();
      expect(parsePositiveIntId("1.mp4")).toBeNull();
      expect(parsePositiveIntId("1abc")).toBeNull();
      expect(parsePositiveIntId("01")).toBeNull();
      expect(parsePositiveIntId("0")).toBeNull();
      expect(parsePositiveIntId("-5")).toBeNull();
      expect(parsePositiveIntId("999999999999")).toBeNull();
      expect(parsePositiveIntId("")).toBeNull();
      expect(parsePositiveIntId(null)).toBeNull();
    });
  });
});

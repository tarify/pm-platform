import { describe, expect, it } from "vitest";
import { formatDate, formatDateTime, isSemVerLike, linesOf } from "./format.js";

describe("Simplified Chinese date formatting", () => {
  it("renders stable UTC dates in zh-CN order", () => {
    expect(formatDate("2026-12-18T00:00:00.000Z")).toBe("2026年12月18日");
    expect(formatDate(null)).toBe("未设置");
    expect(formatDate("not-a-date")).toBe("未设置");
    expect(formatDate(null, "目标未设置")).toBe("目标未设置");
  });

  it("renders date-times with an explicit UTC marker", () => {
    expect(formatDateTime("2026-11-28T16:20:00.000Z")).toBe(
      "2026年11月28日 16:20 UTC",
    );
    expect(formatDateTime(undefined)).toBe("未知时间");
  });
});

describe("input helpers", () => {
  it("splits non-empty trimmed lines", () => {
    expect(linesOf(" one \n\n two \r\n")).toEqual(["one", "two"]);
  });

  it("accepts SemVer-shaped versions only", () => {
    expect(isSemVerLike("1.4.0")).toBe(true);
    expect(isSemVerLike("v1.4.0")).toBe(false);
    expect(isSemVerLike("1.4")).toBe(false);
  });
});
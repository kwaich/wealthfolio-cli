import { describe, expect, it, vi } from "vitest";
import { targetFilter } from "../../src/commands/curated";
import { dayBoundary, today, todayIn } from "../../src/commands/args";
import { json, mockFetch, run, useTempConfig, type Recorded } from "../helpers";

useTempConfig();

const TARGETS = [
  { id: "t1", name: "Core", scopeType: "account", scopeId: "acc-1", archivedAt: null },
  { id: "t0", name: "Old", scopeType: "all", scopeId: null, archivedAt: "2026-01-01" },
];

function server(routes: Record<string, unknown> = {}) {
  return mockFetch((req: Recorded) => {
    const key = `${req.method} ${req.path.split("?")[0]}`;
    if (key in routes) return json(routes[key]);
    if (key === "GET /api/v1/allocation-targets") return json(TARGETS);
    return json({ ok: true });
  });
}

describe("wf sync", () => {
  it("syncs every asset when no --asset is given, and calls nothing else", async () => {
    const seen = server();
    const res = await run("sync");
    expect(res.code).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      method: "POST",
      path: "/api/v1/market-data/sync",
      body: { refetchAll: false },
    });
    expect(res.json()).toEqual({ queued: true });
  });

  it("passes assets and refetch flags", async () => {
    const seen = server();
    await run("sync", "--asset", "AAPL", "--asset", "MSFT", "--recent-days", "30");
    expect(seen[0]!.body).toEqual({
      assetIds: ["AAPL", "MSFT"],
      refetchAll: false,
      refetchRecentDays: 30,
    });
  });

  it("rejects a bad --recent-days with exit 2", async () => {
    server();
    expect((await run("sync", "--recent-days", "x")).code).toBe(2);
  });
});

describe("wf rebalance", () => {
  it("uses the only active target and its account scope for drift", async () => {
    const seen = server();
    const res = await run("rebalance");
    expect(res.code).toBe(0);
    const drift = seen[1]!;
    expect(drift).toMatchObject({ method: "POST", path: "/api/v1/allocation-targets/t1/drift" });
    expect(drift.body).toEqual({
      filter: { type: "account", accountId: "acc-1" },
      includeHoldings: false,
    });
    expect(seen).toHaveLength(2);
    expect(res.json()).toMatchObject({ target: { id: "t1", name: "Core" } });
  });

  it("adds a plan with --cash, with sorted unique asset ids", async () => {
    const seen = server();
    await run(
      "rebalance",
      "--target",
      "Core",
      "--cash",
      "1500.5",
      "--mode",
      "rebalance",
      "--asset",
      "b",
      "--asset",
      "a",
      "--asset",
      "b",
    );
    expect(seen[2]).toMatchObject({
      method: "POST",
      path: "/api/v1/allocation-targets/worksheet/generate",
      body: {
        targetId: "t1",
        mode: "rebalance",
        rule: "current_holding_proportions",
        cash: { trackedCashToUse: 0, externalContribution: { "acc-1": 1500.5 } },
        selectedAccountIds: ["acc-1"],
        filter: { type: "account", accountId: "acc-1" },
        eligibleAssetIds: ["a", "b"],
      },
    });
  });

  it("exits 2 for --cash when the target has no account and --account is missing", async () => {
    server({
      "GET /api/v1/allocation-targets": [{ id: "t2", name: "All", scopeType: "all" }],
    });
    const res = await run("rebalance", "--cash", "100");
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("--account");
  });

  it("drops category colours unless --full", async () => {
    const drift = {
      rows: [{ categoryId: "c1", color: "#fff", driftBps: 10 }],
      holdings: { rows: [{ symbol: "SAP", categoryColor: "#fff" }] },
    };
    server({ "POST /api/v1/allocation-targets/t1/drift": drift });
    expect((await run("rebalance", "--holdings")).json()).toMatchObject({
      drift: {
        rows: [{ categoryId: "c1", driftBps: 10 }],
        holdings: { rows: [{ symbol: "SAP" }] },
      },
    });
    expect(((await run("rebalance", "--full")).json() as { drift: unknown }).drift).toEqual(drift);
  });

  it("exits 2 when several targets are active and none is picked", async () => {
    server({
      "GET /api/v1/allocation-targets": [
        { ...TARGETS[0], archivedAt: null },
        { id: "t2", name: "Other", scopeType: "all", archivedAt: null },
      ],
    });
    const res = await run("rebalance");
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("--target");
  });

  it("rejects an unknown --mode", async () => {
    server();
    expect((await run("rebalance", "--mode", "yolo")).code).toBe(2);
  });

  it("picks the active target over an archived one with the same name", async () => {
    server({
      "GET /api/v1/allocation-targets": [
        { id: "old", name: "Core", scopeType: "all", archivedAt: "2026-01-01" },
        { id: "new", name: "Core", scopeType: "all", archivedAt: null },
      ],
    });
    expect((await run("rebalance", "--target", "Core")).json()).toMatchObject({
      target: { id: "new" },
    });
  });

  it.each([
    ["--mode", "rebalance"],
    ["--asset", "x"],
    ["--account", "a"],
  ])("refuses %s without --cash", async (...flag) => {
    const seen = server();
    const res = await run("rebalance", ...flag);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("--cash");
    expect(seen).toHaveLength(0);
  });

  it("does not print an empty list of targets", async () => {
    server({ "GET /api/v1/allocation-targets": [] });
    expect((await run("rebalance", "--target", "x")).stderr).not.toContain("Targets:");
  });

  it("maps target scopes like the web app", () => {
    expect(targetFilter({ id: "", name: "", scopeType: "all" })).toEqual({ type: "all" });
    expect(targetFilter({ id: "", name: "", scopeType: "portfolio", scopeId: "p" })).toEqual({
      type: "portfolio",
      portfolioId: "p",
    });
  });
});

describe("wf spending report", () => {
  // The app's timezone, not the machine's, sets where each day starts.
  const SETTINGS = { "GET /api/v1/settings": { timezone: "Asia/Hong_Kong" } };
  const report = (seen: Recorded[]) => seen.find((r) => r.path === "/api/v1/spending/report")!;

  it("sends whole days in the app's timezone as RFC 3339, and the accounts", async () => {
    const seen = server(SETTINGS);
    await run(
      "spending",
      "report",
      "--from",
      "2026-01-01",
      "--to",
      "2026-03-31",
      "--account",
      "a1",
    );
    expect(report(seen)).toMatchObject({
      method: "POST",
      body: {
        startDate: "2025-12-31T16:00:00.000Z",
        endDate: "2026-03-31T15:59:59.999Z",
        accountIds: ["a1"],
      },
    });
  });

  it.each([
    ["this month so far", [], "2026-09-30T16:00:00.000Z", "2026-10-18T15:59:59.999Z"],
    [
      "the first day of the --to month",
      ["--to", "2026-01-31"],
      "2025-12-31T16:00:00.000Z",
      "2026-01-31T15:59:59.999Z",
    ],
  ])("without --from, covers %s", async (_name, args, startDate, endDate) => {
    vi.useFakeTimers({ now: new Date(2026, 9, 18, 12) });
    try {
      const seen = server(SETTINGS);
      expect((await run("spending", "report", ...args)).code).toBe(0);
      expect(report(seen).body).toEqual({ startDate, endDate });
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops the per-day totals unless --full", async () => {
    const report = {
      current: { outflow: 10 },
      spendingBreakdown: [{ categoryId: "cat_food", amount: 10 }],
      byDay: [{ date: "2026-01-01" }],
      byDayByCategory: [{ date: "2026-01-01", categoryId: "cat_food" }],
    };
    server({ "POST /api/v1/spending/report": report });
    expect((await run("spending", "report")).json()).toEqual({
      current: { outflow: 10 },
      spendingBreakdown: [{ categoryId: "cat_food", amount: 10 }],
    });
    expect((await run("spending", "report", "--full")).json()).toEqual(report);
  });

  it.each([
    [["--from", "2026-13-40"]],
    [["--from", "2026-02-30"]],
    [["--from", "2026-05-01", "--to", "2026-04-01"]],
  ])("exits 2 for bad dates %j", async (args) => {
    server();
    expect((await run("spending", "report", ...args)).code).toBe(2);
  });
});

describe("dayBoundary", () => {
  it("handles UTC, offsets and a DST change", () => {
    expect(dayBoundary("2025-11-01", "start", "UTC")).toBe("2025-11-01T00:00:00.000Z");
    expect(todayIn("Asia/Tokyo", new Date("2026-10-31T16:00:00Z"))).toBe("2026-11-01");
    expect(todayIn("America/Los_Angeles", new Date("2026-11-01T03:00:00Z"))).toBe("2026-10-31");
    expect(dayBoundary("2025-11-01", "start", "America/New_York")).toBe("2025-11-01T04:00:00.000Z");
    // London moves to BST at 01:00 UTC on 2025-03-30; the day ends at 22:59:59.999 UTC.
    expect(dayBoundary("2025-03-30", "end", "Europe/London")).toBe("2025-03-30T22:59:59.999Z");
  });

  it("follows the web app where daylight saving skips midnight", () => {
    expect(dayBoundary("2025-04-25", "start", "Africa/Cairo")).toBe("2025-04-24T22:00:00.000Z");
    expect(dayBoundary("2025-04-24", "end", "Africa/Cairo")).toBe("2025-04-24T21:59:59.999Z");
    expect(dayBoundary("2025-04-05", "end", "America/Santiago")).toBe("2025-04-06T03:59:59.999Z");
  });
});

describe("wf budget", () => {
  it.each([
    [["--period", "2026-09"], "/api/v1/spending/budget?periodKey=2026-09"],
    [[], "/api/v1/spending/budget"],
  ])("sends periodKey as a query only when given: %j", async (args, path) => {
    const seen = server();
    await run("budget", ...args);
    expect(seen[0]!.path).toBe(path);
  });

  it("prints computed rows without ids, colours or empty categories unless --full", async () => {
    const category = (name: string, target: number, actual: number) => ({
      taxonomyId: "spending_categories",
      categoryId: `cat_${name}`,
      groupId: "g1",
      parentId: null,
      name,
      color: "#fff",
      icon: "Home",
      target,
      actual,
      rolloverIn: 0,
      rolloverOut: 0,
      remaining: target - actual,
      overspent: actual > target,
      hasDefaultTarget: false,
      hasMonthOverride: false,
      rolloverEnabled: false,
    });
    const budget = {
      state: { groups: [{ id: "g1", name: "Needs" }], groupAssignments: [], targets: [] },
      computed: {
        currency: "USD",
        periodKey: "2026-09",
        fxAsOf: "2026-09-30",
        groupRows: [
          {
            group: { id: "g1", name: "Needs", color: "#fff", createdAt: "x" },
            categoryTargetTotal: 500,
            buffer: 0,
            plannedTotal: 500,
            actual: 600,
            rolloverIn: 0,
            rolloverOut: 0,
            remaining: -100,
            overspent: true,
            rolloverEnabled: false,
            categories: [category("housing", 500, 600), category("bills", 0, 0)],
          },
        ],
        ungroupedRows: [],
        incomeRows: [category("salary", 0, 0)],
        totals: { spendingPlanned: 500, spendingActual: 600 },
      },
    };
    server({ "GET /api/v1/spending/budget": budget });
    expect((await run("budget")).json()).toEqual({
      periodKey: "2026-09",
      currency: "USD",
      totals: { spendingPlanned: 500, spendingActual: 600 },
      groups: [
        {
          name: "Needs",
          planned: 500,
          actual: 600,
          remaining: -100,
          overspent: true,
          categories: [
            {
              categoryId: "cat_housing",
              name: "housing",
              target: 500,
              actual: 600,
              remaining: -100,
              overspent: true,
            },
          ],
        },
      ],
      ungrouped: [],
      income: [],
    });
    expect((await run("budget", "--full")).json()).toEqual(budget);
  });

  it("keeps each group's savings figures", async () => {
    const group = {
      group: { name: "Savings" },
      plannedTotal: 0,
      buffer: 0,
      actual: 0,
      rolloverIn: 0,
      rolloverOut: 0,
      remaining: 0,
      overspent: false,
      savingsTargetTotal: 100,
      savingsActual: 40,
      categories: [],
    };
    const computed = {
      currency: "USD",
      periodKey: "2026-09",
      totals: {},
      groupRows: [group],
      ungroupedRows: [],
      incomeRows: [],
    };
    server({ "GET /api/v1/spending/budget": { state: {}, computed } });
    expect((await run("budget")).json()).toMatchObject({
      groups: [{ name: "Savings", savingsTargetTotal: 100, savingsActual: 40 }],
    });
  });

  it("rejects a bad month", async () => {
    server();
    expect((await run("budget", "--period", "2026-9")).code).toBe(2);
  });
});

describe("wf alt-asset value", () => {
  it("PUTs the valuation with the amount as a decimal string", async () => {
    const seen = server();
    await run(
      "alt-asset",
      "value",
      "house-1",
      "850000.00",
      "--date",
      "2026-06-30",
      "--notes",
      "appraisal",
    );
    expect(seen[0]).toMatchObject({
      method: "PUT",
      path: "/api/v1/alternative-assets/house-1/valuation",
      body: { value: "850000.00", date: "2026-06-30", notes: "appraisal" },
    });
  });

  it("defaults the date to today", async () => {
    const seen = server();
    await run("alt-asset", "value", "car", "12000");
    expect(seen[0]!.body).toEqual({ value: "12000", date: today() });
  });

  it("rejects a non-decimal amount", async () => {
    const seen = server();
    expect((await run("alt-asset", "value", "car", "12k")).code).toBe(2);
    expect(seen).toHaveLength(0);
  });
});

const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

const sourcePath = path.resolve(__dirname, "../lib/public-data.ts");
const sourceText = fs.readFileSync(sourcePath, "utf8");
const compiled = ts.transpileModule(sourceText, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    strict: true
  },
  fileName: sourcePath
});
const loadedModule = new Module(sourcePath, module);
loadedModule.filename = sourcePath;
loadedModule.paths = Module._nodeModulePaths(path.dirname(sourcePath));
loadedModule._compile(compiled.outputText, sourcePath);
const { normalisePDMODataset, PDMO_DATASETS, fetchPDMOPublicData } = loadedModule.exports;

const domesticSource = {
  dataset: PDMO_DATASETS.domestic,
  url: "https://pdmo.treasury.go.ke/data/domestic_instruments.json",
  page: "https://pdmo.treasury.go.ke/domestic-debt"
};

test("monthly periods become the correct calendar month end", () => {
  const result = normalisePDMODataset(domesticSource, {
    unit: "KES Bn",
    updated_at: "2026-11-07T11:37:02+00:00",
    columns: ["Jul-25", "Aug-25"],
    rows: [{ label: "Treasury Bonds", values: [5180.21, 5366.9] }]
  });

  assert.equal(result.observations[0].observed_at, "2025-07-31T00:00:00.000Z");
  assert.equal(result.observations[1].observed_at, "2025-08-31T00:00:00.000Z");
  assert.equal(result.observations[1].value, 5366.9);
});

test("financial-year periods map to the financial-year end date", () => {
  const result = normalisePDMODataset({
    dataset: PDMO_DATASETS.macro,
    url: "https://pdmo.treasury.go.ke/data/macro_annual.json",
    page: "https://pdmo.treasury.go.ke/macroeconomic-data"
  }, {
    unit: null,
    columns: ["FY 2020/21", "FY 2025/26"],
    rows: [{ label: "Real GDP Growth (%)", values: [3.7, 4.8] }]
  });

  assert.equal(result.observations[0].observed_at, "2021-06-30T00:00:00.000Z");
  assert.equal(result.observations[1].observed_at, "2026-06-30T00:00:00.000Z");
  assert.equal(result.observations[0].unit, "%");
});

test("zero values are retained, while blank and non-finite values are skipped", () => {
  const result = normalisePDMODataset(domesticSource, {
    unit: "KES Bn",
    columns: ["Jul-25", "Aug-25", "Sep-25", "Oct-25"],
    rows: [{ label: "Treasury Bills", values: [0, null, "", "not-a-number"] }]
  });

  assert.equal(result.observations.length, 1);
  assert.equal(result.observations[0].value, 0);
  assert.equal(result.series[0].observations, 1);
});

test("a series with misaligned periods is rejected", () => {
  assert.throws(() => normalisePDMODataset(domesticSource, {
    unit: "KES Bn",
    columns: ["Jul-25", "Aug-25"],
    rows: [{ label: "Treasury Bills", values: [1] }]
  }), /values and period columns do not match/);
});

test("selected series metadata retains source URL, attribution and update time", () => {
  const result = normalisePDMODataset(domesticSource, {
    unit: "KES Bn",
    updated_at: "2026-11-07T11:37:02+00:00",
    columns: ["Aug-26"],
    rows: [{ label: "Treasury Bonds", values: [6365.63] }]
  });

  assert.equal(result.series[0].source_url, domesticSource.url);
  assert.equal(result.series[0].source_page, domesticSource.page);
  assert.equal(result.series[0].source_updated_at, "2026-11-07T11:37:02+00:00");
  assert.match(result.observations[0].source_name, /National Treasury/);
});


test("partial public-source failures are disclosed without inventing observations", async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url) === domesticSource.url) {
      return {
        ok: true,
        json: async () => ({
          unit: "KES Bn",
          updated_at: "2026-11-07T11:37:02+00:00",
          columns: ["Aug-26"],
          rows: [{ label: "Treasury Bonds", values: [6365.63] }]
        })
      };
    }
    throw new Error("upstream timeout");
  };

  try {
    const result = await fetchPDMOPublicData();
    assert.equal(result.overview.status, "ok");
    assert.equal(result.overview.dataset_count, 1);
    assert.equal(result.overview.total_observations, 1);
    assert.equal(result.observations.length, 1);
    assert.equal(result.observations[0].value, 6365.63);
    assert.equal(result.observations[0].dataset, PDMO_DATASETS.domestic);
    assert.match(result.overview.message, /4 public dataset\(s\) were temporarily unavailable/);
    assert.equal(result.overview.latest_observation, "2026-08-31T00:00:00.000Z");
  } finally {
    global.fetch = originalFetch;
  }
});


test("transient PDMO connection failures retry once and report per-source health", async () => {
  const originalFetch = global.fetch;
  const attempts = new Map();
  global.fetch = async (url) => {
    const key = String(url);
    const count = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, count);

    if (key === domesticSource.url) {
      if (count === 1) throw new Error("temporary network failure");
      return {
        ok: true,
        json: async () => ({
          unit: "KES Bn",
          updated_at: "2026-11-07T11:37:02+00:00",
          columns: ["Aug-26"],
          rows: [{ label: "Treasury Bonds", values: [6365.63] }]
        })
      };
    }
    return { ok: false, status: 503 };
  };

  try {
    const result = await fetchPDMOPublicData();
    const domestic = result.overview.source_health.find((item) => item.dataset === PDMO_DATASETS.domestic);
    assert.equal(attempts.get(domesticSource.url), 2);
    assert.equal(domestic.status, "available");
    assert.equal(domestic.observations, 1);
    assert.equal(domestic.last_observed_at, "2026-08-31T00:00:00.000Z");

    const unavailable = result.overview.source_health.filter((item) => item.status === "unavailable");
    assert.equal(unavailable.length, 4);
    assert.equal(unavailable.every((item) => item.message.includes("HTTP 503")), true);
    assert.equal(unavailable.every((item) => attempts.get(item.source_url) === 2), true);
    assert.match(result.overview.message, /4 public dataset\(s\) were temporarily unavailable after one retry/);
    assert.equal(result.overview.total_observations, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test("non-retryable PDMO client errors are not retried", async () => {
  const originalFetch = global.fetch;
  const attempts = new Map();
  global.fetch = async (url) => {
    const key = String(url);
    attempts.set(key, (attempts.get(key) ?? 0) + 1);
    if (key === domesticSource.url) return { ok: false, status: 404 };
    if (key === "https://pdmo.treasury.go.ke/data/external_creditors.json") {
      return {
        ok: true,
        json: async () => ({
          unit: "KES Bn",
          columns: ["Aug-26"],
          rows: [{ label: "External debt", values: [50] }]
        })
      };
    }
    return { ok: false, status: 503 };
  };

  try {
    const result = await fetchPDMOPublicData();
    assert.equal(attempts.get(domesticSource.url), 1);
    const domestic = result.overview.source_health.find((item) => item.dataset === PDMO_DATASETS.domestic);
    assert.equal(domestic.status, "unavailable");
    assert.match(domestic.message, /HTTP 404/);
  } finally {
    global.fetch = originalFetch;
  }
});


const freshnessPath = path.resolve(__dirname, "../lib/freshness.ts");
const freshnessSource = fs.readFileSync(freshnessPath, "utf8");
const freshnessCompiled = ts.transpileModule(freshnessSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    strict: true
  },
  fileName: freshnessPath
});
const freshnessModule = new Module(freshnessPath, module);
freshnessModule.filename = freshnessPath;
freshnessModule.paths = Module._nodeModulePaths(path.dirname(freshnessPath));
freshnessModule._compile(freshnessCompiled.outputText, freshnessPath);
const { observationAgeDays } = freshnessModule.exports;

test("observation age uses UTC calendar days and handles missing or invalid dates", () => {
  const now = new Date("2026-11-30T10:00:00.000Z");
  assert.equal(observationAgeDays("2026-08-31T00:00:00.000Z", now), 91);
  assert.equal(observationAgeDays("2026-11-30T23:00:00.000Z", now), 0);
  assert.equal(observationAgeDays("2026-12-01T00:00:00.000Z", now), -1);
  assert.equal(observationAgeDays(null, now), null);
  assert.equal(observationAgeDays("not-a-date", now), null);
});

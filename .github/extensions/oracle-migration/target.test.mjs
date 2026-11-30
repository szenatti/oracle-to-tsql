import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTarget, loadTarget, saveTarget, targetPromptSection, TEMPLATE, TARGET_FILE } from "./target.mjs";

const parse = (obj) => parseTarget(JSON.stringify(obj));

test("the shipped template means the target isn't set", () => {
    const r = parse(TEMPLATE);
    assert.equal(r.set, false);
    assert.deepEqual(r.errors, []);
});

test("Azure SQL MI maps to the container that matches its update policy", () => {
    const cases = {
        SQLServer2022: ["2022-latest", 160],
        sqlserver2025: ["2025-latest", 170],
        AlwaysUpToDate: ["2025-latest", 170],
    };
    for (const [policy, [tag, level]] of Object.entries(cases)) {
        const r = parse({ platform: "azure-sql-mi", miUpdatePolicy: policy });
        assert.deepEqual(r.errors, [], policy);
        assert.equal(r.target.testImage, `mcr.microsoft.com/mssql/server:${tag}`, policy);
        assert.equal(r.target.compatibilityLevel, level, policy);
    }
});

test("an unknown or missing MI update policy is tested as SQL Server 2025 with a warning", () => {
    for (const raw of [{ platform: "azure-sql-mi" }, { platform: "Azure-SQL-MI", miUpdatePolicy: "unknown" }]) {
        const r = parse(raw);
        assert.equal(r.target.miUpdatePolicy, "unknown");
        assert.equal(r.target.engine, "SQL Server 2025");
        assert.match(r.warnings[0], /az sql mi show/);
    }
});

test("Azure SQL Database compiles on SQL Server 2025 with RCSI and lists the differences page", () => {
    const r = parse({ platform: "azure-sql-db" });
    assert.equal(r.target.compatibilityLevel, 170);
    assert.equal(r.target.readCommittedSnapshot, true);
    assert.match(r.target.platformDifferences, /azure-sql\/database/);
    assert.ok(targetPromptSection(r).some((l) => l.includes("READ_COMMITTED_SNAPSHOT ON")));
});

test("invalid targets are reported, not thrown", () => {
    assert.match(parse({ platform: "oracle" }).errors[0], /"platform" must be one of/);
    assert.match(parse({ platform: "sql-server-2022", miUpdatePolicy: "SQLServer2022" }).errors[0], /only to platform azure-sql-mi/);
    assert.match(parse({ platform: "azure-sql-mi", miUpdatePolicy: "SQLServer2019" }).errors[0], /"miUpdatePolicy" must be one of/);
    assert.match(parse({ platform: "sql-server-2019", compatibilityLevel: 160 }).errors[0], /above the 150/);
    assert.match(parse({ platform: "sql-server-2025", compatibilityLevel: 155 }).errors[0], /must be one of/);
    assert.match(parse({ platform: "sql-server-2025", collation: "x; DROP" }).errors[0], /collation/);
    assert.match(parseTarget("{ nope").errors[0], /not valid JSON/);
    assert.match(parseTarget("[]").errors[0], /JSON object/);
    assert.deepEqual(parseTarget('\uFEFF{"platform": "sql-server-2022"}').errors, []);
});

test("a lower compatibility level and a pinned image are accepted", () => {
    const r = parse({ platform: "sql-server-2025", compatibilityLevel: 160, testImage: "mcr.microsoft.com/mssql/server:2025-CU1-ubuntu-22.04" });
    assert.deepEqual(r.errors, []);
    assert.equal(r.target.compatibilityLevel, 160);
    assert.equal(r.target.testImage, "mcr.microsoft.com/mssql/server:2025-CU1-ubuntu-22.04");
    assert.deepEqual(r.warnings, []);
    assert.equal(parse({ platform: "sql-server-2022", testImage: "mcr.microsoft.com/mssql/server:2025-latest" }).warnings.length, 1);
});

test("saveTarget writes canonical values and keeps the comment; invalid input writes nothing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "o2t-target-"));
    try {
        assert.equal((await loadTarget(dir)).found, false);
        await writeFile(join(dir, TARGET_FILE), JSON.stringify({ $comment: "team note", platform: null }));
        assert.equal((await saveTarget(dir, { platform: "AZURE-SQL-MI", miUpdatePolicy: "sqlserver2022" })).set, true);
        const saved = JSON.parse(await readFile(join(dir, TARGET_FILE), "utf-8"));
        assert.equal(saved.$comment, "team note");
        assert.equal(saved.platform, "azure-sql-mi");
        assert.equal(saved.miUpdatePolicy, "SQLServer2022");
        assert.equal((await loadTarget(dir)).target.compatibilityLevel, 160);

        assert.equal((await saveTarget(dir, { platform: "nope" })).errors.length, 1);
        assert.equal(JSON.parse(await readFile(join(dir, TARGET_FILE), "utf-8")).platform, "azure-sql-mi");
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

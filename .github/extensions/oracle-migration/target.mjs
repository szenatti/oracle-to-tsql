// Target platform for the converted T-SQL: which SQL Server engine the agents write for,
// and which SQL Server container image and compatibility level the compile test uses.
// Rules and sources: .github/skills/oracle-tsql-reference/references/target-platforms.md

import { readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const TARGET_FILE = "migration-target.json";

const IMAGE = (tag) => `mcr.microsoft.com/mssql/server:${tag}`;

const ENGINES = {
    2019: { engine: "SQL Server 2019", majorVersion: 15, maxCompatibilityLevel: 150, testImage: IMAGE("2019-latest") },
    2022: { engine: "SQL Server 2022", majorVersion: 16, maxCompatibilityLevel: 160, testImage: IMAGE("2022-latest") },
    2025: { engine: "SQL Server 2025", majorVersion: 17, maxCompatibilityLevel: 170, testImage: IMAGE("2025-latest") },
};

export const PLATFORMS = {
    "sql-server-2019": { label: "SQL Server 2019", engineYear: 2019 },
    "sql-server-2022": { label: "SQL Server 2022", engineYear: 2022 },
    "sql-server-2025": { label: "SQL Server 2025", engineYear: 2025 },
    "azure-sql-mi": { label: "Azure SQL Managed Instance", engineYear: null },
    "azure-sql-db": { label: "Azure SQL Database", engineYear: 2025, rcsi: true },
};

// Values match `az sql mi show --query databaseFormat` and `--database-format`
export const MI_POLICIES = {
    SQLServer2022: { label: "SQL Server 2022 update policy", engineYear: 2022 },
    SQLServer2025: { label: "SQL Server 2025 update policy", engineYear: 2025 },
    AlwaysUpToDate: { label: "Always-up-to-date update policy", engineYear: 2025 },
    unknown: { label: "update policy unknown", engineYear: 2025 },
};

const COMPAT_LEVELS = [100, 110, 120, 130, 140, 150, 160, 170];
const DOCS = {
    "azure-sql-mi": "https://learn.microsoft.com/azure/azure-sql/managed-instance/transact-sql-tsql-differences-sql-server",
    "azure-sql-db": "https://learn.microsoft.com/azure/azure-sql/database/transact-sql-tsql-differences-sql-server",
};

function findKey(map, value) {
    if (typeof value !== "string") return undefined;
    return Object.keys(map).find((k) => k.toLowerCase() === value.trim().toLowerCase());
}

export function parseTarget(json) {
    const result = { file: TARGET_FILE, found: true, set: false, errors: [], warnings: [], target: null };
    let raw;
    try {
        raw = JSON.parse(json.replace(/^\uFEFF/, ""));
    } catch (e) {
        result.errors.push(`${TARGET_FILE} is not valid JSON: ${e.message}`);
        return result;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        result.errors.push(`${TARGET_FILE} must contain a JSON object`);
        return result;
    }
    return resolveTarget(raw, result);
}

export function resolveTarget(raw, result = { file: TARGET_FILE, found: true, set: false, errors: [], warnings: [], target: null }) {
    if (raw.platform === null || raw.platform === undefined || raw.platform === "") return result;

    const platform = findKey(PLATFORMS, raw.platform);
    if (!platform) {
        result.errors.push(`"platform" must be one of ${Object.keys(PLATFORMS).join(", ")} (got ${JSON.stringify(raw.platform)})`);
        return result;
    }
    const p = PLATFORMS[platform];
    let engineYear = p.engineYear;
    let miUpdatePolicy = null;
    let label = p.label;

    if (platform === "azure-sql-mi") {
        const given = raw.miUpdatePolicy ?? "unknown";
        miUpdatePolicy = findKey(MI_POLICIES, given);
        if (!miUpdatePolicy) {
            result.errors.push(`"miUpdatePolicy" must be one of ${Object.keys(MI_POLICIES).join(", ")} (got ${JSON.stringify(given)})`);
            return result;
        }
        engineYear = MI_POLICIES[miUpdatePolicy].engineYear;
        label = `${p.label} (${MI_POLICIES[miUpdatePolicy].label})`;
        if (miUpdatePolicy === "unknown") {
            result.warnings.push(
                "Managed instance update policy unknown: assuming SQL Server 2025 (compatibility level 170). " +
                "Check it with `az sql mi show -g <resource-group> -n <instance> --query databaseFormat -o tsv`. " +
                "If it returns SQLServer2022, set miUpdatePolicy to SQLServer2022, then convert and compile again.",
            );
        }
        if (miUpdatePolicy === "AlwaysUpToDate") {
            result.warnings.push("Always-up-to-date has no matching SQL Server release; the compile test uses SQL Server 2025, the closest match.");
        }
    } else if (raw.miUpdatePolicy !== undefined && raw.miUpdatePolicy !== null) {
        result.errors.push(`"miUpdatePolicy" applies only to platform azure-sql-mi`);
        return result;
    }

    const engine = ENGINES[engineYear];
    let compatibilityLevel = engine.maxCompatibilityLevel;
    if (raw.compatibilityLevel !== undefined && raw.compatibilityLevel !== null) {
        if (!COMPAT_LEVELS.includes(raw.compatibilityLevel)) {
            result.errors.push(`"compatibilityLevel" must be one of ${COMPAT_LEVELS.join(", ")}`);
            return result;
        }
        if (raw.compatibilityLevel > engine.maxCompatibilityLevel) {
            result.errors.push(`"compatibilityLevel" ${raw.compatibilityLevel} is above the ${engine.maxCompatibilityLevel} that ${label} supports`);
            return result;
        }
        compatibilityLevel = raw.compatibilityLevel;
        if (compatibilityLevel < 150) {
            result.warnings.push(`Compatibility level ${compatibilityLevel} is below 150; the toolkit's rules assume 150 or higher.`);
        }
    }

    let collation = null;
    if (raw.collation !== undefined && raw.collation !== null) {
        if (typeof raw.collation !== "string" || !/^[A-Za-z0-9_]+$/.test(raw.collation)) {
            result.errors.push(`"collation" must be a collation name such as Latin1_General_100_BIN2`);
            return result;
        }
        collation = raw.collation;
    }

    let testImage = engine.testImage;
    if (raw.testImage !== undefined && raw.testImage !== null) {
        if (typeof raw.testImage !== "string" || !/^[\w./:@-]+$/.test(raw.testImage)) {
            result.errors.push(`"testImage" must be a container image reference such as ${engine.testImage}`);
            return result;
        }
        testImage = raw.testImage;
        if (!testImage.startsWith(IMAGE(String(engineYear)))) {
            result.warnings.push(`testImage ${testImage} doesn't look like a SQL Server ${engineYear} image (${IMAGE(`${engineYear}-…`)}).`);
        }
    }

    result.set = true;
    result.target = {
        platform,
        label,
        miUpdatePolicy,
        engine: engine.engine,
        majorVersion: engine.majorVersion,
        compatibilityLevel,
        maxCompatibilityLevel: engine.maxCompatibilityLevel,
        collation,
        testImage,
        readCommittedSnapshot: Boolean(p.rcsi),
        platformDifferences: DOCS[platform] || null,
    };
    return result;
}

export async function loadTarget(cwd) {
    const path = join(cwd, TARGET_FILE);
    if (!existsSync(path)) {
        return { file: TARGET_FILE, found: false, set: false, errors: [], warnings: [], target: null };
    }
    return parseTarget(await readFile(path, "utf-8"));
}

export async function saveTarget(cwd, input) {
    const raw = {
        platform: input.platform ?? null,
        miUpdatePolicy: input.miUpdatePolicy ?? null,
        compatibilityLevel: input.compatibilityLevel ?? null,
        collation: input.collation ?? null,
        testImage: input.testImage ?? null,
    };
    const result = resolveTarget(raw);
    if (result.errors.length || !result.set) return result;
    // Store the canonical spellings
    raw.platform = result.target.platform;
    raw.miUpdatePolicy = result.target.miUpdatePolicy;
    const path = join(cwd, TARGET_FILE);
    let comment = TEMPLATE.$comment;
    if (existsSync(path)) {
        try {
            comment = JSON.parse((await readFile(path, "utf-8")).replace(/^\uFEFF/, "")).$comment ?? comment;
        } catch {
            // keep the default comment
        }
    }
    await writeFile(path, JSON.stringify({ $comment: comment, ...raw }, null, 2) + "\n");
    return result;
}

export const TEMPLATE = {
    $comment:
        "Target platform for the converted T-SQL. platform: sql-server-2019 | sql-server-2022 | sql-server-2025 | azure-sql-mi | azure-sql-db (null = ask). " +
        "miUpdatePolicy (azure-sql-mi only): SQLServer2022 | SQLServer2025 | AlwaysUpToDate | unknown. Rules: .github/skills/oracle-tsql-reference/references/target-platforms.md",
    platform: null,
    miUpdatePolicy: null,
    compatibilityLevel: null,
    collation: null,
    testImage: null,
};

// One line for status output
export function targetSummary(result) {
    if (result.errors.length) return `invalid ${TARGET_FILE}: ${result.errors.join("; ")}`;
    if (!result.set) return `not set — ask the user, then call set_migration_target (or edit ${TARGET_FILE})`;
    const t = result.target;
    return `${t.label}; compatibility level ${t.compatibilityLevel}; compile test image ${t.testImage}`;
}

// Section added to every sub-agent prompt
export function targetPromptSection(result) {
    const t = result.target;
    const lines = [
        ``,
        `## Target platform`,
        ``,
        `From \`${TARGET_FILE}\` (rules: \`.github/skills/oracle-tsql-reference/references/target-platforms.md\`):`,
        `- Platform: ${t.label}`,
        `- Engine: ${t.engine} (features above it are not allowed)`,
        `- Compatibility level: ${t.compatibilityLevel}`,
        `- Collation: ${t.collation || "not set — use the one recorded in Part 1 of the report"}`,
        `- Compile test image: ${t.testImage}${t.readCommittedSnapshot ? " (database with READ_COMMITTED_SNAPSHOT ON)" : ""}`,
    ];
    if (t.platformDifferences) lines.push(`- Platform restrictions the container can't catch: ${t.platformDifferences}`);
    for (const w of result.warnings) lines.push(`- ⚠️ ${w}`);
    return lines;
}

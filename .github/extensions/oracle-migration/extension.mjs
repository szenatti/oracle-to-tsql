import { joinSession } from "@github/copilot-sdk/extension";
import { readdir, stat, readFile, writeFile, mkdir } from "node:fs/promises";
import { join, relative, basename, extname, dirname } from "node:path";
import { existsSync } from "node:fs";
import { analyzeSources, loadOverrides, OVERRIDES_FILE } from "./exclusions.mjs";
import {
    loadTarget, saveTarget, targetSummary, targetPromptSection, TARGET_FILE, TEMPLATE as TARGET_TEMPLATE, PLATFORMS, MI_POLICIES,
} from "./target.mjs";

const CWD = process.cwd();
const ORACLE_DIR = join(CWD, "oracle-sql");
const TSQL_DIR = join(CWD, "tsql-output");
const REPORTS_DIR = join(CWD, "migration-reports");
const STATE_FILE = join(REPORTS_DIR, ".migration-state.json");

const SQL_EXTENSIONS = new Set([".sql", ".pls", ".pks", ".pkb", ".trg", ".vw", ".fnc", ".prc", ".typ"]);
const PHASES = ["evaluate", "convert", "validate", "analyze"];
const PHASE_AGENTS = {
    evaluate: "oracle-evaluator.md",
    convert: "oracle-to-tsql.md",
    validate: "tsql-validator.md",
    analyze: "performance-analyzer.md",
};

// --- File discovery ---

async function collectSqlFiles(dir, root = dir) {
    const results = [];
    if (!existsSync(dir)) return results;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
            results.push(...(await collectSqlFiles(fullPath, root)));
        } else if (entry.isFile() && SQL_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
            const stats = await stat(fullPath);
            const content = await readFile(fullPath, "utf-8");
            results.push({
                relPath: toPosixPath(relative(root, fullPath)),
                size: stats.size,
                lines: content.split("\n").length,
                modified: stats.mtime.toISOString(),
            });
        }
    }
    return results;
}

// Relative path → slug for report filenames (preserves subdirs as dashes)
function pathToSlug(relPath) {
    return relPath.replace(/[\\/]/g, "--").replace(/\.[^.]+$/, "");
}

// relPath is always stored with "/" so Windows and macOS/Linux produce the same state keys
function toPosixPath(p) {
    return p.replace(/\\/g, "/");
}

function normalizeRelPathArgs(tools) {
    return tools.map((tool) => ({
        ...tool,
        handler: (args, ...rest) =>
            tool.handler(
                args && typeof args.relPath === "string" ? { ...args, relPath: toPosixPath(args.relPath) } : args,
                ...rest,
            ),
    }));
}

// --- Excluded objects (backup, dated and leftover tables) ---

async function detectExclusions(files) {
    const sources = [];
    for (const f of files) {
        sources.push({ relPath: f.relPath, content: await readFile(join(ORACLE_DIR, f.relPath), "utf-8") });
    }
    return analyzeSources(sources, await loadOverrides(CWD));
}

function exclusionCounts(fileResult) {
    return {
        excludedObjects: fileResult?.excludedObjects || 0,
        excludedStatements: fileResult?.excluded.length || 0,
        flaggedObjects: fileResult?.flagged.length || 0,
        includedByOverride: fileResult?.included.length || 0,
    };
}

function exclusionPromptSection(phase, fileResult) {
    const rules = "`.github/skills/oracle-tsql-reference/references/object-exclusions.md`";
    const lines = [``, `## Excluded and commented-out code`, ``];
    if (fileResult) {
        const rows = (list) => list.map((r) => "  " + JSON.stringify(r)).join(",\n");
        lines.push(
            `The extension detected these candidates (\`get_object_exclusions\` returns the same data). Confirm each against ${rules}:`,
            "```json",
            `{\n "excluded": [\n${rows(fileResult.excluded)}\n ],\n "flagged": [\n${rows(fileResult.flagged)}\n ],\n "included": [\n${rows(fileResult.included)}\n ]\n}`,
            "```",
        );
    } else {
        lines.push(`The extension found no backup, dated or leftover tables in this file. Still apply ${rules}.`);
    }
    const task = {
        evaluate: "Write section 1.8 of the migration report with every candidate, keeping the EX-/FL- IDs (write \"None\" if there are none).",
        convert: "Comment out every EX- statement with its `-- MIGRATION EXCLUDED [EX-nnn]:` marker. Add any other code you comment out as new EX- rows in section 1.8, and fill in the output lines.",
        validate: "Check that `MIGRATION EXCLUDED` markers in the T-SQL and the rows in section 1.8 match one to one, and that no live statement references an excluded table.",
    }[phase];
    if (task) lines.push(``, task);
    return lines;
}

// --- Persistent state ---

async function loadState() {
    if (!existsSync(STATE_FILE)) return {};
    let raw;
    try {
        raw = JSON.parse(await readFile(STATE_FILE, "utf-8"));
    } catch {
        return {};
    }
    // Older Windows runs stored "a\b.sql"; prefer the "/" entry if both exist
    const state = {};
    for (const [key, value] of Object.entries(raw)) {
        const posix = toPosixPath(key);
        if (!(posix in state) || posix === key) state[posix] = value;
    }
    return state;
}

async function saveState(state) {
    if (!existsSync(REPORTS_DIR)) await mkdir(REPORTS_DIR, { recursive: true });
    await writeFile(STATE_FILE, JSON.stringify(state, null, 2));
}

// Ensure a work item exists for a file, return its entry
function ensureItem(state, relPath) {
    if (!state[relPath]) {
        state[relPath] = {
            evaluate: "pending",
            convert: "pending",
            validate: "pending",
            analyze: "pending",
        };
    }
    return state[relPath];
}

// --- Artifact paths ---

function oraclePath(relPath) {
    return join("oracle-sql", relPath);
}
function tsqlPath(relPath) {
    return join("tsql-output", relPath);
}
function reportPath(phase, relPath) {
    return join("migration-reports", `${phase}-${pathToSlug(relPath)}.md`);
}

// --- Session ---

const session = await joinSession({
    hooks: {
        onSessionStart: async () => {
            await session.log("Oracle→T-SQL Migration toolkit loaded (batch mode)");
        },
        onUserPromptSubmitted: async (input) => {
            const prompt = input.prompt.toLowerCase();
            if (
                prompt.includes("oracle") || prompt.includes("tsql") || prompt.includes("t-sql") ||
                prompt.includes("migrat") || prompt.includes("convert") ||
                prompt.includes("evaluat") || prompt.includes("validat") || prompt.includes("orchestrat")
            ) {
                const oracleFiles = await collectSqlFiles(ORACLE_DIR);
                const tsqlFiles = await collectSqlFiles(TSQL_DIR);
                if (oracleFiles.length > 0 || tsqlFiles.length > 0) {
                    const target = targetSummary(await loadTarget(CWD));
                    return {
                        additionalContext: `Project status: ${oracleFiles.length} Oracle SQL source file(s), ${tsqlFiles.length} T-SQL output file(s). Target platform: ${target}. Use migration_status for detailed per-file state.`,
                    };
                }
            }
        },
    },
    tools: normalizeRelPathArgs([
        // ── Discovery ──
        {
            name: "scan_oracle_files",
            description:
                "Scans oracle-sql/ and returns structured JSON array of all Oracle SQL files with relative path, size, lines, and modified date. Also detects backup, dated and leftover tables to comment out (counts per file; details via get_object_exclusions) and syncs migration state for any new files.",
            parameters: { type: "object", properties: {} },
            handler: async () => {
                const files = await collectSqlFiles(ORACLE_DIR);
                if (files.length === 0) {
                    return JSON.stringify({ files: [], message: "No SQL files in oracle-sql/. Drop files there to begin." });
                }
                const exclusions = await detectExclusions(files);

                // Sync state for any newly discovered files
                const state = await loadState();
                for (const f of files) {
                    ensureItem(state, f.relPath).exclusions = exclusionCounts(exclusions.files[f.relPath]);
                }
                await saveState(state);
                const target = await loadTarget(CWD);

                return JSON.stringify({
                    target: { summary: targetSummary(target), errors: target.errors, warnings: target.warnings },
                    count: files.length,
                    totalLines: files.reduce((s, f) => s + f.lines, 0),
                    totalSizeKB: +(files.reduce((s, f) => s + f.size, 0) / 1024).toFixed(1),
                    exclusions: {
                        ...exclusions.totals,
                        overridesFile: exclusions.overrides.found ? OVERRIDES_FILE : `${OVERRIDES_FILE} (not found — built-in rules only)`,
                        overrideErrors: exclusions.overrides.errors,
                        unmatchedOverrides: exclusions.overrides.unmatched,
                    },
                    files: files.map((f) => ({
                        relPath: f.relPath,
                        lines: f.lines,
                        sizeKB: +(f.size / 1024).toFixed(1),
                        modified: f.modified.split("T")[0],
                        exclusions: exclusionCounts(exclusions.files[f.relPath]),
                    })),
                });
            },
        },
        {
            name: "get_object_exclusions",
            description:
                "Returns the backup, dated and leftover tables detected in oracle-sql/: statements to comment out (EX- IDs, with dependent indexes, grants, comments and DML), tables kept but flagged for a decision (FL- IDs, with the code that uses them), and overrides applied from migration-exclusions.json. Rules: .github/skills/oracle-tsql-reference/references/object-exclusions.md.",
            parameters: {
                type: "object",
                properties: {
                    relPath: { type: "string", description: "Optional relative path of one Oracle SQL file. Omit for all files." },
                },
            },
            handler: async (args) => {
                const files = await collectSqlFiles(ORACLE_DIR);
                const exclusions = await detectExclusions(files);
                if (args?.relPath) {
                    if (!files.some((f) => f.relPath === args.relPath)) {
                        return JSON.stringify({ error: `File not found in oracle-sql/: ${args.relPath}` });
                    }
                    return JSON.stringify({
                        relPath: args.relPath,
                        overrides: exclusions.overrides,
                        ...(exclusions.files[args.relPath] || { excluded: [], flagged: [], included: [], excludedObjects: 0 }),
                    }, null, 2);
                }
                return JSON.stringify(exclusions, null, 2);
            },
        },

        // ── Target platform ──
        {
            name: "get_migration_target",
            description:
                `Returns the target platform from ${TARGET_FILE}: platform, Azure SQL Managed Instance update policy, engine, compatibility level, collation and the SQL Server container image for the compile test. "set": false means the user hasn't chosen a target yet — ask them, then call set_migration_target. Rules: .github/skills/oracle-tsql-reference/references/target-platforms.md.`,
            parameters: { type: "object", properties: {} },
            handler: async () => JSON.stringify({ summary: targetSummary(await loadTarget(CWD)), ...(await loadTarget(CWD)) }, null, 2),
        },
        {
            name: "set_migration_target",
            description:
                `Writes the user's chosen target platform to ${TARGET_FILE} and returns the resolved settings. Only call this with values the user gave or confirmed. For azure-sql-mi, pass the update policy the user gave (az sql mi show --query databaseFormat), or "unknown" — unknown is tested as SQL Server 2025.`,
            parameters: {
                type: "object",
                properties: {
                    platform: { type: "string", enum: Object.keys(PLATFORMS), description: "Target platform." },
                    miUpdatePolicy: { type: "string", enum: Object.keys(MI_POLICIES), description: "azure-sql-mi only: the instance's update policy (databaseFormat)." },
                    compatibilityLevel: { type: "integer", description: "Optional. Database compatibility level; defaults to the highest the engine supports." },
                    collation: { type: "string", description: "Optional. Database collation, if already decided." },
                    testImage: { type: "string", description: "Optional. Container image for the compile test, to pin a cumulative update tag." },
                },
                required: ["platform"],
            },
            handler: async (args) => {
                const result = await saveTarget(CWD, args);
                return JSON.stringify({ saved: result.set && !result.errors.length, summary: targetSummary(result), ...result }, null, 2);
            },
        },

        // ── Status ──
        {
            name: "migration_status",
            description:
                "Returns structured JSON migration status for every tracked file across all phases (evaluate/convert/validate/analyze). Statuses: pending, in_progress, done, failed.",
            parameters: { type: "object", properties: {} },
            handler: async () => {
                const state = await loadState();
                const keys = Object.keys(state);
                if (keys.length === 0) {
                    return JSON.stringify({ files: [], message: "No files tracked. Run scan_oracle_files first." });
                }

                const summary = { total: keys.length };
                for (const phase of PHASES) {
                    summary[phase] = { pending: 0, in_progress: 0, done: 0, failed: 0 };
                }
                summary.exclusions = { excludedObjects: 0, excludedStatements: 0, flaggedObjects: 0, includedByOverride: 0 };

                const items = keys.map((relPath) => {
                    const item = state[relPath];
                    for (const phase of PHASES) summary[phase][item[phase] || "pending"]++;
                    for (const k of Object.keys(summary.exclusions)) summary.exclusions[k] += item.exclusions?.[k] || 0;
                    return { relPath, ...item };
                });

                return JSON.stringify({ target: targetSummary(await loadTarget(CWD)), summary, files: items });
            },
        },

        // ── Batch planning ──
        {
            name: "generate_batch_plan",
            description:
                "Generates a batch execution plan for a given phase. Returns structured JSON with: list of work items (files needing processing), the agent prompt file to read, source/output paths for each file, and a ready-to-use sub-agent prompt template per file. Use phase 'full' to plan evaluate→convert→validate→analyze pipeline.",
            parameters: {
                type: "object",
                properties: {
                    phase: {
                        type: "string",
                        description: "Migration phase: 'evaluate', 'convert', 'validate', 'analyze', or 'full' for the complete pipeline.",
                        enum: ["evaluate", "convert", "validate", "analyze", "full"],
                    },
                },
                required: ["phase"],
            },
            handler: async (args) => {
                const state = await loadState();
                const keys = Object.keys(state);
                if (keys.length === 0) {
                    return JSON.stringify({ error: "No files tracked. Run scan_oracle_files first." });
                }

                // Sub-agents can't ask the user, so the target must be settled before dispatch
                const target = await loadTarget(CWD);
                if (target.errors.length || !target.set) {
                    return JSON.stringify({
                        error: `Migration target ${targetSummary(target)}`,
                        hint: "Ask the user for the target platform (and, for Azure SQL Managed Instance, the update policy), then call set_migration_target and generate the plan again.",
                    });
                }

                const phases = args.phase === "full" ? PHASES : [args.phase];
                const plan = { phase: args.phase, target: target.target, targetWarnings: target.warnings, batches: [] };
                const sourceFiles = (await collectSqlFiles(ORACLE_DIR)).filter((f) => keys.includes(f.relPath));
                const exclusions = await detectExclusions(sourceFiles);
                if (exclusions.overrides.errors.length) plan.overrideErrors = exclusions.overrides.errors;

                for (const phase of phases) {
                    // Find files pending for this phase
                    // For convert/validate/analyze, require the prior phase to be done
                    const priorPhase = { convert: "evaluate", validate: "convert", analyze: "validate" }[phase];
                    const pending = keys.filter((relPath) => {
                        const item = state[relPath];
                        if ((item[phase] || "pending") !== "pending") return false;
                        if (priorPhase && item[priorPhase] !== "done") return false;
                        return true;
                    });

                    if (pending.length === 0) continue;

                    const workItems = pending.map((relPath) => {
                        const slug = pathToSlug(relPath);
                        const agentFile = `.github/agents/${PHASE_AGENTS[phase]}`;
                        const src = oraclePath(relPath);
                        const out =
                            phase === "convert"
                                ? tsqlPath(relPath)
                                : reportPath(phase, relPath);

                        // Build the sub-agent prompt
                        const priorArtifacts = [];
                        if (phase !== "evaluate") {
                            priorArtifacts.push(`- Evaluation report: ${reportPath("evaluate", relPath)}`);
                        }
                        if (phase === "validate" || phase === "analyze") {
                            priorArtifacts.push(`- Converted T-SQL: ${tsqlPath(relPath)}`);
                        }
                        if (phase === "analyze") {
                            priorArtifacts.push(`- Validation report: ${reportPath("validate", relPath)}`);
                        }

                        const prompt = [
                            `You are working on an Oracle SQL to T-SQL migration project.`,
                            ``,
                            `## Your Task`,
                            `${phase.charAt(0).toUpperCase() + phase.slice(1)} the file: \`${src}\``,
                            ``,
                            `## Instructions`,
                            `1. Read the rules file: \`.github/agents/${PHASE_AGENTS[phase]}\` — follow ALL rules described there.`,
                            `2. Read the reference skill: \`.github/skills/oracle-tsql-reference/SKILL.md\` — always read \`references/semantic-differences.md\`, then the reference files it lists for the constructs in the source`,
                            `3. Read the source Oracle SQL: \`${src}\``,
                            ...(priorArtifacts.length
                                ? [`4. Read prior artifacts (if they exist):`, ...priorArtifacts]
                                : []),
                            `${priorArtifacts.length ? priorArtifacts.length + 5 : 4}. Perform the ${phase} following the rules.`,
                            `${priorArtifacts.length ? priorArtifacts.length + 6 : 5}. Save output to: \`${out}\``,
                            ``,
                            `## Output Path`,
                            `\`${out}\``,
                            ...(phase === "convert"
                                ? [``, `Create the parent folders of the output path first if they don't exist.`]
                                : []),
                            ...targetPromptSection(target),
                            ...(phase === "validate"
                                ? [``, `Don't run the compile test: the orchestrator compiles the whole package once after this batch. Write section 2.6 with Result \`⏳ Pending package compile\`.`]
                                : []),
                            ...(phase === "analyze" ? [] : exclusionPromptSection(phase, exclusions.files[relPath])),
                        ].join("\n");

                        return {
                            relPath,
                            phase,
                            agentFile,
                            sourcePath: src,
                            outputPath: out,
                            subAgentName: `${phase}-${slug}`,
                            subAgentDescription: `${phase.charAt(0).toUpperCase() + phase.slice(1)} ${relPath}`,
                            subAgentPrompt: prompt,
                        };
                    });

                    plan.batches.push({
                        phase,
                        fileCount: workItems.length,
                        items: workItems,
                    });
                }

                plan.totalFiles = plan.batches.reduce((s, b) => s + b.fileCount, 0);
                return JSON.stringify(plan, null, 2);
            },
        },

        // ── Work item lifecycle ──
        {
            name: "claim_work_item",
            description:
                "Marks a file+phase as 'in_progress'. Call this before dispatching a sub-agent for a file. Prevents duplicate work. Returns the work item details.",
            parameters: {
                type: "object",
                properties: {
                    relPath: { type: "string", description: "Relative path of the Oracle SQL file (e.g., 'pkg_orders.sql' or 'schemas/hr/emp.sql')." },
                    phase: { type: "string", enum: ["evaluate", "convert", "validate", "analyze"] },
                },
                required: ["relPath", "phase"],
            },
            handler: async (args) => {
                const state = await loadState();
                const item = ensureItem(state, args.relPath);
                const current = item[args.phase] || "pending";

                if (current === "in_progress") {
                    return JSON.stringify({ status: "already_claimed", relPath: args.relPath, phase: args.phase });
                }
                if (current === "done") {
                    return JSON.stringify({ status: "already_done", relPath: args.relPath, phase: args.phase });
                }

                item[args.phase] = "in_progress";
                await saveState(state);
                return JSON.stringify({ status: "claimed", relPath: args.relPath, phase: args.phase });
            },
        },
        {
            name: "complete_work_item",
            description:
                "Marks a file+phase as 'done' after a sub-agent finishes successfully. Records the output artifact path.",
            parameters: {
                type: "object",
                properties: {
                    relPath: { type: "string", description: "Relative path of the Oracle SQL file." },
                    phase: { type: "string", enum: ["evaluate", "convert", "validate", "analyze"] },
                    artifactPath: { type: "string", description: "Path to the generated output file (report or T-SQL)." },
                },
                required: ["relPath", "phase"],
            },
            handler: async (args) => {
                const state = await loadState();
                const item = ensureItem(state, args.relPath);
                item[args.phase] = "done";
                if (!item.artifacts) item.artifacts = {};
                item.artifacts[args.phase] = args.artifactPath || "";
                await saveState(state);
                return JSON.stringify({ status: "completed", relPath: args.relPath, phase: args.phase });
            },
        },
        {
            name: "fail_work_item",
            description:
                "Marks a file+phase as 'failed' when a sub-agent errors. Records the error message. The item can be retried later.",
            parameters: {
                type: "object",
                properties: {
                    relPath: { type: "string", description: "Relative path of the Oracle SQL file." },
                    phase: { type: "string", enum: ["evaluate", "convert", "validate", "analyze"] },
                    error: { type: "string", description: "Error message or reason for failure." },
                },
                required: ["relPath", "phase", "error"],
            },
            handler: async (args) => {
                const state = await loadState();
                const item = ensureItem(state, args.relPath);
                item[args.phase] = "failed";
                if (!item.errors) item.errors = {};
                item.errors[args.phase] = args.error;
                await saveState(state);
                return JSON.stringify({ status: "failed", relPath: args.relPath, phase: args.phase, error: args.error });
            },
        },
        {
            name: "reset_work_item",
            description:
                "Resets a file+phase back to 'pending' so it can be retried. Use after fixing issues or to re-run a phase.",
            parameters: {
                type: "object",
                properties: {
                    relPath: { type: "string", description: "Relative path of the Oracle SQL file." },
                    phase: { type: "string", enum: ["evaluate", "convert", "validate", "analyze"] },
                },
                required: ["relPath", "phase"],
            },
            handler: async (args) => {
                const state = await loadState();
                const item = ensureItem(state, args.relPath);
                item[args.phase] = "pending";
                if (item.errors) delete item.errors[args.phase];
                await saveState(state);
                return JSON.stringify({ status: "reset", relPath: args.relPath, phase: args.phase });
            },
        },

        // ── Reports ──
        {
            name: "list_migration_reports",
            description:
                "Lists all migration reports in migration-reports/ as structured JSON with type classification.",
            parameters: { type: "object", properties: {} },
            handler: async () => {
                if (!existsSync(REPORTS_DIR)) return JSON.stringify({ reports: [] });
                const entries = await readdir(REPORTS_DIR);
                const reports = entries
                    .filter((e) => e.endsWith(".md"))
                    .map((name) => {
                        let type = "unknown";
                        if (name.startsWith("evaluation-") || name.startsWith("evaluate-")) type = "evaluation";
                        else if (name.startsWith("validation-")) type = "validation";
                        else if (name.startsWith("performance-")) type = "performance";
                        else if (name.startsWith("migration-")) type = "consolidated";
                        else if (name.includes("summary")) type = "summary";
                        return { name, type, path: join("migration-reports", name) };
                    });
                return JSON.stringify({ count: reports.length, reports });
            },
        },

        // ── Consolidated report ──
        {
            name: "generate_consolidated_report",
            description:
                "Generates a single consolidated migration report per file by merging all phase reports (evaluate, validation, performance). Reads per-phase reports as source-of-truth and produces migration-<slug>.md.",
            parameters: {
                type: "object",
                properties: {
                    relPath: { type: "string", description: "Relative path of the Oracle SQL file." },
                },
                required: ["relPath"],
            },
            handler: async (args) => {
                const slug = pathToSlug(args.relPath);
                const phaseReports = {
                    evaluate: reportPath("evaluate", args.relPath),
                    validate: reportPath("validate", args.relPath),
                    analyze: reportPath("analyze", args.relPath),
                };

                const sections = {};
                const available = [];
                for (const [phase, path] of Object.entries(phaseReports)) {
                    const fullPath = join(CWD, path);
                    if (existsSync(fullPath)) {
                        sections[phase] = await readFile(fullPath, "utf-8");
                        available.push(phase);
                    }
                }

                if (available.length === 0) {
                    return JSON.stringify({ error: "No phase reports found for this file.", relPath: args.relPath });
                }

                const outPath = join("migration-reports", `migration-${slug}.md`);
                const now = new Date().toISOString().split("T")[0];

                let consolidated = [
                    `# Consolidated Migration Report: ${args.relPath}`,
                    ``,
                    `> **Source**: \`oracle-sql/${args.relPath}\``,
                    `> **Generated**: ${now}`,
                    `> **Phases Included**: ${available.join(", ")}`,
                    ``,
                    `---`,
                    ``,
                ];

                if (sections.evaluate) {
                    consolidated.push(`## 1. Evaluation`, ``, sections.evaluate, ``, `---`, ``);
                }
                if (sections.validate) {
                    consolidated.push(`## 2. Validation Results`, ``, sections.validate, ``, `---`, ``);
                }
                if (sections.analyze) {
                    consolidated.push(`## 3. Performance Analysis`, ``, sections.analyze, ``, `---`, ``);
                }

                await writeFile(join(CWD, outPath), consolidated.join("\n"));
                return JSON.stringify({
                    status: "generated",
                    relPath: args.relPath,
                    outputPath: outPath,
                    phasesIncluded: available,
                });
            },
        },

        // ── Init ──
        {
            name: "init_migration_project",
            description: "Creates oracle-sql/, tsql-output/, migration-reports/ directories, initializes empty migration state, and creates migration-target.json (target not set) if it's missing.",
            parameters: { type: "object", properties: {} },
            handler: async () => {
                const dirs = [ORACLE_DIR, TSQL_DIR, REPORTS_DIR];
                const created = [];
                for (const dir of dirs) {
                    if (!existsSync(dir)) {
                        await mkdir(dir, { recursive: true });
                        created.push(relative(CWD, dir));
                    }
                }
                if (!existsSync(STATE_FILE)) await saveState({});
                const targetPath = join(CWD, TARGET_FILE);
                if (!existsSync(targetPath)) {
                    await writeFile(targetPath, JSON.stringify(TARGET_TEMPLATE, null, 2) + "\n");
                    created.push(TARGET_FILE);
                }
                return JSON.stringify({
                    created,
                    message: created.length > 0
                        ? `Created: ${created.join(", ")}. Drop Oracle SQL files into oracle-sql/ and set the target platform to begin.`
                        : "Project structure already exists.",
                });
            },
        },
    ]),
});

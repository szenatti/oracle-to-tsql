# Utilization Guide

How to use this Oracle-to-TSQL migration toolkit with **GitHub Copilot CLI** and **VS Code with GitHub Copilot Chat**.

---

## Prerequisites

- [GitHub Copilot](https://github.com/features/copilot) subscription (Individual, Business, or Enterprise)
- One of:
  - **Copilot CLI** (`gh copilot` or `copilot` standalone)
  - **VS Code** with the [GitHub Copilot Chat](https://marketplace.visualstudio.com/items?itemName=GitHub.copilot-chat) extension (v0.22+)
- This repository cloned locally
- **Docker Desktop** (recommended), running and set to Linux containers, so the validator can compile the output in a SQL Server container that matches your target. Windows: use the WSL 2 backend. Apple silicon: turn on *Use Rosetta for x86_64/amd64 emulation*. Without Docker the pipeline still runs, but reports say "Not compiled".

---

## Choosing the Target Platform

Before the first phase runs, the agents need to know where the converted code will run. The answer is stored in `migration-target.json` at the repository root; commit it with the project. It ships with `"platform": null`, so the first agent you run asks:

1. **Platform:** SQL Server 2019, 2022 or 2025, Azure SQL Managed Instance, or Azure SQL Database.
2. **Azure SQL Managed Instance only, the update policy:** `SQLServer2022`, `SQLServer2025` or `AlwaysUpToDate`. Find it in the portal under **Maintenance and updates**, or run the command below (the same in bash, zsh and PowerShell). If you don't know it, the agents assume SQL Server 2025 and add a warning.
   ```
   az sql mi show -g <resource-group> -n <instance> --query databaseFormat -o tsv
   ```

You can also name the target in your prompt (`@migration-orchestrator migrate all to Azure SQL Managed Instance`), or edit the file yourself:

```json
{ "platform": "azure-sql-mi", "miUpdatePolicy": "SQLServer2025", "compatibilityLevel": null, "collation": null, "testImage": null }
```

| Target | Compile test container | Compatibility level |
|---|---|---|
| SQL Server 2019 / 2022 / 2025 | `mcr.microsoft.com/mssql/server:2019-latest` / `2022-latest` / `2025-latest` | 150 / 160 / 170 |
| Azure SQL MI, SQL Server 2022 update policy | `2022-latest` | 160 |
| Azure SQL MI, SQL Server 2025 or Always-up-to-date policy, or unknown | `2025-latest` | 170 |
| Azure SQL Database | `2025-latest` (with `READ_COMMITTED_SNAPSHOT ON`) | 170 |

Full rules: [target-platforms.md](.github/skills/oracle-tsql-reference/references/target-platforms.md).

---

## VS Code vs Copilot CLI — Feature Comparison

| Feature | VS Code Copilot Chat | Copilot CLI |
|---------|---------------------|-------------|
| Custom agents (`@oracle-evaluator`, etc.) | ✅ | ✅ |
| Global instructions (copilot-instructions.md) | ✅ | ✅ |
| Agent skills (`.github/skills/`) | ✅ | ✅ |
| Path-specific instructions (auto-context) | ✅ | ✅ |
| Single-file migration | ✅ | ✅ |
| Batch migration (`@migration-orchestrator`) | ✅ Sequential | ✅ Parallel (sub-agents) |
| Custom extension tools (`scan_oracle_files`) | ❌ | ✅ |
| Queue state management | ❌ | ✅ |
| Parallel sub-agent dispatch | ❌ | ✅ |

> **Both environments support the full migration workflow.** VS Code processes files one at a time; Copilot CLI can parallelize across multiple files using sub-agents and extension tools.

---

## Using with VS Code + GitHub Copilot Chat

### Setup

1. **Clone the repo** and open it in VS Code:
   ```bash
   git clone https://github.com/samueltauil/oracle-to-tsql.git
   cd oracle-to-tsql
   code .
   ```
   On macOS, `code` works only after running **Shell Command: Install 'code' command in PATH** from the VS Code command palette. The Windows installer adds it for you.

2. **Drop your Oracle SQL files** into the `oracle-sql/` folder (drag-and-drop or copy).

3. **Open Copilot Chat** (`Ctrl+Shift+I` / `Cmd+Shift+I`) or use the Chat panel.

### Using Custom Agents

In the Copilot Chat input, type `@` to see available agents, then select one:

```mermaid
flowchart LR
    U["Type @ in chat"] --> A["Select agent"]
    A --> P["Type your prompt"]
    P --> R["Agent processes\nand responds"]
```

#### Evaluate a single file
```
@oracle-evaluator evaluate oracle-sql/pkg_orders.sql
```

#### Convert a file
```
@oracle-to-tsql convert oracle-sql/pkg_orders.sql
```

#### Validate a converted file
```
@tsql-validator validate tsql-output/pkg_orders.sql against its Oracle source
```

#### Analyze performance
```
@performance-analyzer analyze tsql-output/pkg_orders.sql
```

#### Batch migrate all files
```
@migration-orchestrator migrate all files in oracle-sql/
```

### Using Context-Aware Instructions

The toolkit automatically provides context based on which files you're viewing:

| When you open files in... | Copilot automatically knows... |
|---------------------------|-------------------------------|
| `oracle-sql/` | These are read-only Oracle source files for analysis |
| `tsql-output/` | These must follow T-SQL output standards (headers, SET options, TRY/CATCH) |
| `migration-reports/` | These are reports with specific format requirements |

This means even **regular Copilot Chat** (without `@agent`) gives migration-aware suggestions when you're working in these directories.

### Tips for VS Code

- **Attach files to chat**: Click the 📎 icon or drag files into the chat to give the agent more context.
- **Use `#file` references**: Type `#file:oracle-sql/my_proc.sql` in the chat to reference specific files.
- **Inline chat** (`Ctrl+I` / `Cmd+I`): Select Oracle SQL code and ask Copilot to convert it inline.
- **Compare side-by-side**: Open the Oracle file and its T-SQL output side by side to review conversions.

---

## Using with GitHub Copilot CLI

### Setup

1. **Clone and enter the repo**:
   ```bash
   git clone https://github.com/samueltauil/oracle-to-tsql.git
   cd oracle-to-tsql
   ```

2. **Drop your Oracle SQL files** into `oracle-sql/`:
   ```bash
   cp /path/to/your/oracle-files/*.sql oracle-sql/
   ```
   You can also copy whole folders (`cp -R` in bash, `Copy-Item -Recurse` in PowerShell); output keeps the same relative paths. In Windows `cmd.exe`, use `copy`.

3. **Start a Copilot CLI session**:
   ```bash
   copilot
   ```

### Custom Tools (Copilot CLI only)

> **Note**: The extension tools below are only available in Copilot CLI, not in VS Code Copilot Chat. In VS Code, the agents use built-in file and terminal tools instead.

The extension provides tools that the CLI agent can use. Ask Copilot to use them:

```
> Scan all Oracle SQL files in the project
```
→ Copilot calls `scan_oracle_files`, discovers files, syncs state.

```
> Show migration status
```
→ Copilot calls `migration_status`, shows per-file progress.

```
> Which tables will be commented out?
```
→ Copilot calls `get_object_exclusions`, lists the backup, dated and leftover tables it will comment out (`EX-` rows) and the look-alikes kept for a decision (`FL-` rows).

```
> Set the migration target to Azure SQL Managed Instance with the SQL Server 2025 update policy
```
→ Copilot calls `set_migration_target`, writes `migration-target.json` and shows the container image and compatibility level the validator will use. `get_migration_target` shows the current target.

### Single-File Workflow

#### Step 1: Evaluate

```
> @oracle-evaluator evaluate oracle-sql/pkg_orders.sql
```

Copilot reads the Oracle file, identifies complexity, Oracle-specific features, dependencies, and saves a report to `migration-reports/evaluation-pkg_orders.md`.

#### Step 2: Convert

```
> @oracle-to-tsql convert oracle-sql/pkg_orders.sql
```

Copilot reads the evaluation report for context, then converts the Oracle SQL to T-SQL following 100+ conversion rules, saving to `tsql-output/pkg_orders.sql`.

#### Step 3: Validate

```
> @tsql-validator validate tsql-output/pkg_orders.sql
```

Copilot compares the converted T-SQL against the original Oracle SQL, checking for semantic equivalence, common conversion bugs (empty-string-as-NULL, DECODE-with-NULL, ROWNUM ordering), and features the target doesn't allow. It then compiles the file in a disposable SQL Server container matching the target, using `compile-test.sh` on macOS/Linux or `compile-test.ps1` on Windows, and saves the report.

#### Step 4: Performance Analysis

```
> @performance-analyzer analyze tsql-output/pkg_orders.sql
```

Copilot reviews the T-SQL for cursor-to-set-based opportunities, implicit conversions, index recommendations, and SQL Server-specific optimizations.

### Batch Workflow (Multiple Files)

The `@migration-orchestrator` agent dispatches parallel sub-agents — one per file:

```mermaid
sequenceDiagram
    participant User
    participant Orchestrator as @migration-orchestrator
    participant Extension as Extension (state)
    participant SA1 as Sub-Agent 1
    participant SA2 as Sub-Agent 2
    participant SAN as Sub-Agent N

    User->>Orchestrator: migrate all to Azure SQL Managed Instance
    Orchestrator->>Extension: get_migration_target
    Extension-->>Orchestrator: not set
    Orchestrator->>User: Which update policy does the instance use?
    User-->>Orchestrator: SQLServer2025
    Orchestrator->>Extension: set_migration_target(azure-sql-mi, SQLServer2025)
    Orchestrator->>Extension: scan_oracle_files
    Extension-->>Orchestrator: [file_a.sql, file_b.sql, ...]
    Orchestrator->>Extension: generate_batch_plan("full")
    Extension-->>Orchestrator: work items with prompts

    par Batch 1 (up to 5 parallel)
        Orchestrator->>Extension: claim_work_item(file_a, evaluate)
        Orchestrator->>SA1: task(evaluate file_a.sql)
        Orchestrator->>Extension: claim_work_item(file_b, evaluate)
        Orchestrator->>SA2: task(evaluate file_b.sql)
        Orchestrator->>Extension: claim_work_item(file_n, evaluate)
        Orchestrator->>SAN: task(evaluate file_n.sql)
    end

    SA1-->>Orchestrator: ✅ done
    Orchestrator->>Extension: complete_work_item(file_a, evaluate)
    SA2-->>Orchestrator: ❌ failed
    Orchestrator->>Extension: fail_work_item(file_b, evaluate, error)
    SAN-->>Orchestrator: ✅ done
    Orchestrator->>Extension: complete_work_item(file_n, evaluate)

    Orchestrator->>User: Batch complete: 2 ✅, 1 ❌
    Note over Orchestrator: Proceed to convert and validate phases...<br/>after validation, compile the whole package once in the target's container
```

#### Migrate everything

```
> @migration-orchestrator migrate all to SQL Server 2022
```

This runs the full pipeline: **evaluate → convert → validate → analyze** across all files, batched in groups of 5 parallel sub-agents. If you leave out the target and `migration-target.json` doesn't have one, the orchestrator asks first.

#### Run a specific phase

```
> @migration-orchestrator evaluate all
> @migration-orchestrator convert all
> @migration-orchestrator validate all
> @migration-orchestrator analyze all
```

#### Check status

```
> @migration-orchestrator status
```

#### Change the target or compile again

```
> @migration-orchestrator set target
> @migration-orchestrator compile
```

Changing the target means the converted files must be converted and validated again: the orchestrator lists them.

#### Retry failures

```
> @migration-orchestrator retry failed
```

### CLI Tips

- **Start with evaluation**: Always evaluate before converting — the evaluation report gives the converter important context.
- **Check status often**: Use `migration_status` or `@migration-orchestrator status` between batches.
- **Review reports**: Reports in `migration-reports/` contain detailed findings — review them before moving to the next phase.
- **Retry selectively**: After a batch, failed files can be retried without re-running successful ones.

---

## Common Scenarios

### Scenario 1: Quick single-file conversion

You have one Oracle procedure to convert quickly.

```
> @oracle-to-tsql convert oracle-sql/get_employee.sql
```

The converter reads the global instructions for reference tables and produces the T-SQL output.

### Scenario 2: Assess a large codebase before committing to migration

You have 200+ Oracle SQL files and need to understand the scope.

```
> @migration-orchestrator evaluate all
```

After evaluation, review `migration-reports/evaluation-summary.md` for:
- Complexity distribution (how many simple vs. complex files)
- Common patterns across files
- Recommended migration order
- High-risk items needing manual attention

### Scenario 3: Iterative conversion with validation

Convert and validate one file at a time, fixing issues as you go.

```
> @oracle-evaluator evaluate oracle-sql/pkg_billing.sql
  (review evaluation report)

> @oracle-to-tsql convert oracle-sql/pkg_billing.sql
  (review converted output)

> @tsql-validator validate tsql-output/pkg_billing.sql
  (review validation report, fix any issues)

> @performance-analyzer analyze tsql-output/pkg_billing.sql
  (apply performance recommendations)
```

### Scenario 4: Full automated pipeline

Hands-off migration of all files through every phase.

```
> @migration-orchestrator migrate all to Azure SQL Managed Instance
```

The orchestrator asks for the update policy if `migration-target.json` doesn't record one. Then review the generated summary at `migration-reports/migration-summary.md`.

---

## How It Works Under the Hood

```mermaid
graph TB
    subgraph "GitHub Copilot Configuration"
        CI["copilot-instructions.md\n(Always-on rules)"]
        SK["skills/oracle-tsql-reference\n+ oracle-data-profiling\n(loaded on demand)"]
        I1["instructions/oracle-sql\n(auto-attached for oracle-sql/)"]
        I2["instructions/tsql-output\n(auto-attached for tsql-output/)"]
        I3["instructions/migration-reports\n(auto-attached for reports/)"]
    end

    subgraph "Custom Agents"
        A1["@oracle-evaluator"]
        A2["@oracle-to-tsql"]
        A3["@tsql-validator"]
        A4["@performance-analyzer"]
        A5["@migration-orchestrator"]
    end

    subgraph "Extension Tools"
        T1["scan_oracle_files"]
        T2["migration_status"]
        T3["generate_batch_plan"]
        T4["claim / complete / fail\n/ reset work_item"]
        T5["get_object_exclusions"]
        T6["get / set_migration_target"]
    end

    subgraph "State"
        S[".migration-state.json\n(persistent queue)"]
        TG["migration-target.json\n(target platform)"]
    end

    subgraph "Compile test"
        D["compile-test.sh / .ps1\nSQL Server container\nmatching the target"]
    end

    CI --> A1 & A2 & A3 & A4
    SK -.->|"read when needed"| A1 & A2 & A3 & A4
    A5 --> T1 & T2 & T3 & T4 & T5 & T6
    T4 --> S
    T6 --> TG
    TG -.-> A1 & A2 & A3 & A4
    A3 --> D
    T3 --> A1 & A2 & A3 & A4

    I1 -.->|"auto-context"| A1 & A2
    I2 -.->|"auto-context"| A3 & A4
    I3 -.->|"auto-context"| A3 & A4
```

### Configuration Files Explained

| File | What it does | When it activates |
|------|-------------|-------------------|
| `.github/copilot-instructions.md` | Project overview, the 18 critical semantic rules with sources, and coding standards | Every Copilot interaction in this project |
| `.github/skills/oracle-tsql-reference/` | Oracle↔T-SQL mapping tables (data types, functions, syntax, PL/SQL), conversion patterns and the sources behind each rule | Loaded on demand by agents (or when Copilot judges it relevant) |
| `.github/skills/oracle-data-profiling/` | Oracle profiling queries for data-dependent mappings and paired post-load reconciliation queries | When a mapping depends on the data, or after data is loaded |
| `.github/instructions/oracle-sql.instructions.md` | Tells Copilot these are read-only Oracle sources; guides analysis approach | When working with `oracle-sql/**` files |
| `.github/instructions/tsql-output.instructions.md` | Enforces T-SQL output standards (headers, SET options, error handling, GO separators) | When working with `tsql-output/**` files |
| `.github/instructions/migration-reports.instructions.md` | Defines report format with severity tags | When working with `migration-reports/**` files |
| `.github/agents/*.md` | Defines specialized agent behavior with detailed prompts | When you invoke `@agent-name` |
| `.github/extensions/oracle-migration/extension.mjs` | Provides custom tools for file discovery, status tracking, batch orchestration | **Copilot CLI only** — loaded at session start |
| `.github/extensions/oracle-migration/exclusions.mjs` | Detects backup, dated and leftover tables to comment out ([rules](.github/skills/oracle-tsql-reference/references/object-exclusions.md)) | Called by `scan_oracle_files`, `get_object_exclusions` and `generate_batch_plan` |
| `migration-exclusions.json` | Project decisions that override those rules by table name or extra pattern | Read on every scan; commit it |
| `migration-target.json` | Target platform, Azure SQL MI update policy, compatibility level, collation and compile-test image ([rules](.github/skills/oracle-tsql-reference/references/target-platforms.md)) | Read by every agent before it starts; `platform: null` means ask; commit it |
| `.github/extensions/oracle-migration/target.mjs` | Reads and validates `migration-target.json`, resolves the container image and compatibility level | Called by `get_migration_target`, `set_migration_target`, `scan_oracle_files`, `migration_status` and `generate_batch_plan` |
| `.github/skills/oracle-tsql-reference/scripts/compile-test.sh` / `.ps1` | Compile the converted T-SQL in a disposable SQL Server container (bash on macOS/Linux, PowerShell on Windows) | Run by `@tsql-validator` and the orchestrator |

---

## Troubleshooting

### Extension tools not available (VS Code)

**This is expected.** Custom extension tools (`scan_oracle_files`, `migration_status`, etc.) only work in Copilot CLI. In VS Code, agents use built-in file and terminal tools instead. The migration workflow works in both environments — VS Code just processes files sequentially.

### Extension tools not available (Copilot CLI)

If custom tools aren't recognized in Copilot CLI:
- Run `/clear` to restart the session and re-discover extensions
- Ensure you're in the root of this repository (where `.github/` is located)

### Agent not found

If `@oracle-evaluator` or other agents don't appear:
- Ensure you're in the root of this repository
- Ensure the `.github/agents/` directory exists with `.md` files
- **VS Code**: Reload the window (`Ctrl+Shift+P` → "Developer: Reload Window")
- **Copilot CLI**: Run `/clear` to restart the session

### Orchestrator says "tools not available" in VS Code

The orchestrator adapts to the available tools. In VS Code it processes files sequentially using file reading and terminal commands instead of custom extension tools. If it still fails:
- Try processing one file at a time with individual agents instead:
  ```
  @oracle-evaluator evaluate oracle-sql/my_file.sql
  @oracle-to-tsql convert oracle-sql/my_file.sql
  ```

### Sub-agents not running in parallel

Parallel sub-agent dispatch (`task` tool) is **only available in Copilot CLI**. In VS Code, the orchestrator processes files one at a time — this is expected behavior, not an error.

### State file issues (Copilot CLI)

If `migration_status` shows stale data:
```bash
# Reset all state (Unix/macOS/WSL)
rm -f migration-reports/.migration-state.json
# Windows PowerShell
Remove-Item migration-reports/.migration-state.json -Force -ErrorAction SilentlyContinue
# Then re-scan
> scan all oracle files
```

### Agents keep asking for the target, or `generate_batch_plan` refuses

`migration-target.json` has `"platform": null`, is missing, or has an error (`get_migration_target` shows which). Answer the question, or set `platform` (and `miUpdatePolicy` for a managed instance) in the file. Values: [target-platforms.md](.github/skills/oracle-tsql-reference/references/target-platforms.md#choosing-the-target).

### Reports say "Not compiled"

The compile test needs Docker. Check `docker info` (same command in bash, zsh and PowerShell). If it fails, start Docker Desktop, then run `@migration-orchestrator compile` or `@tsql-validator validate tsql-output/<file>` again.

| Symptom | Fix |
|---------|-----|
| Windows: `compile-test.ps1 cannot be loaded because running scripts is disabled` | Run it through `powershell -NoProfile -ExecutionPolicy Bypass -File …` (this one process only), or `pwsh -File …` with PowerShell 7 |
| Windows: `no matching manifest for windows/amd64` | Docker Desktop is set to Windows containers. Switch to Linux containers (WSL 2 backend) |
| Exit code 2: `The container stopped` | Docker Desktop needs at least 2 GB of memory for SQL Server. On Apple silicon, turn on *Use Rosetta for x86_64/amd64 emulation* |
| Exit code 2: `Valid values of the database compatibility level are …` | The compatibility level is higher than the image supports. Check `compatibilityLevel` and `testImage` in `migration-target.json` |
| macOS: `permission denied` running `compile-test.sh` | Run it as `bash .github/skills/oracle-tsql-reference/scripts/compile-test.sh …`, or `chmod +x` it |

# Target Platforms

Which SQL Server engine the converted T-SQL targets, which features that allows, and how the output is compiled in a disposable SQL Server container before review. Every agent reads the target from `migration-target.json` at the repository root.

## Contents

1. [Choosing the target](#choosing-the-target)
2. [Platform table](#platform-table)
3. [Azure SQL Managed Instance update policy](#azure-sql-managed-instance-update-policy)
4. [Features by engine and compatibility level](#features-by-engine-and-compatibility-level)
5. [What the container can't check](#what-the-container-cant-check)
6. [Compile test](#compile-test)
7. [Recording the target](#recording-the-target)

## Choosing the target

`migration-target.json` holds one project-wide decision. Commit it with the project, like `migration-exclusions.json`.

```json
{
  "platform": "azure-sql-mi",
  "miUpdatePolicy": "SQLServer2025",
  "compatibilityLevel": null,
  "collation": null,
  "testImage": null
}
```

| Field | Values | Default when `null` |
|---|---|---|
| `platform` | `sql-server-2019`, `sql-server-2022`, `sql-server-2025`, `azure-sql-mi`, `azure-sql-db` | **Not set: ask the user** |
| `miUpdatePolicy` | `SQLServer2022`, `SQLServer2025`, `AlwaysUpToDate`, `unknown` (`azure-sql-mi` only) | `unknown`, tested as SQL Server 2025 |
| `compatibilityLevel` | 100–170 in steps of 10, up to the engine's maximum | The engine's maximum ([platform table](#platform-table)) |
| `collation` | Database collation, for example `Latin1_General_100_BIN2` | Decided by the evaluator and recorded in Part 1 of the report |
| `testImage` | A `mcr.microsoft.com/mssql/server` tag, to pin a cumulative update | The image in the [platform table](#platform-table) |

**When `platform` is `null` or the file is missing, ask before doing any work.** Sub-agents can't ask, so the orchestrator settles the target before it dispatches them.
- Copilot CLI: `get_migration_target` shows the current value; `set_migration_target` writes the user's answer.
- VS Code: edit `migration-target.json` with the user's answer.

Ask these questions:

1. *Which platform will the converted code run on?* SQL Server 2019, 2022 or 2025, Azure SQL Managed Instance, or Azure SQL Database.
2. For Azure SQL Managed Instance: *Which update policy does the instance use?* The user can check it ([how](#azure-sql-managed-instance-update-policy)). If they don't know, record `unknown`.
3. Optional: *Is a compatibility level or collation already decided?*

Never guess the platform from the prompt wording alone. "Migrate to Azure" could mean either Azure SQL service. Confirm it, then write the file.

## Platform table

| `platform` | Engine the code may use | Compile test image | Default compatibility level | Also check |
|---|---|---|---|---|
| `sql-server-2019` | SQL Server 2019 | `mcr.microsoft.com/mssql/server:2019-latest` | 150 | |
| `sql-server-2022` | SQL Server 2022 | `mcr.microsoft.com/mssql/server:2022-latest` | 160 | |
| `sql-server-2025` | SQL Server 2025 | `mcr.microsoft.com/mssql/server:2025-latest` | 170 | |
| `azure-sql-mi` + `SQLServer2022` | SQL Server 2022 | `2022-latest` | 160 | [Managed Instance differences](#what-the-container-cant-check) |
| `azure-sql-mi` + `SQLServer2025` | SQL Server 2025 | `2025-latest` | 170 | [Managed Instance differences](#what-the-container-cant-check) |
| `azure-sql-mi` + `AlwaysUpToDate` | SQL Server 2025 features. The instance has more, but nothing released as SQL Server matches it | `2025-latest` | 170 | [Managed Instance differences](#what-the-container-cant-check) |
| `azure-sql-mi` + `unknown` | **SQL Server 2025**, with a `-- MIGRATION WARNING:` in the report until the policy is confirmed | `2025-latest` | 170 | [Managed Instance differences](#what-the-container-cant-check) |
| `azure-sql-db` | SQL Server 2025 features, minus what Azure SQL Database lacks | `2025-latest`, database with `READ_COMMITTED_SNAPSHOT ON` | 170 | [Azure SQL Database differences](#what-the-container-cant-check) |

- **Default compatibility levels.** These are the defaults for new databases on each platform. On the SQL Server 2022 update policy, Microsoft Learn lists both 150 and 160, so record the level the instance actually uses (`SELECT compatibility_level FROM sys.databases`). **Refs**: [Compatibility level](https://learn.microsoft.com/sql/t-sql/statements/alter-database-transact-sql-compatibility-level)
- **Lower levels.** Set `compatibilityLevel` when the target database runs at a lower level than its engine allows. Features gated by the level (next section) are then unavailable even though the engine has them. Verified: `REGEXP_LIKE` fails at level 160 on SQL Server 2025.

## Azure SQL Managed Instance update policy

The update policy decides which SQL Server release the instance's features match. **Refs**: [Update policy](https://learn.microsoft.com/azure/azure-sql/managed-instance/update-policy)

| Policy (`databaseFormat`) | Features match | Default for new instances created with |
|---|---|---|
| `SQLServer2022` | SQL Server 2022 | PowerShell, Azure CLI, REST API versions before `2026-08-01-preview` |
| `SQLServer2025` | SQL Server 2025 | Azure portal, REST API `2026-08-01-preview` and later |
| `AlwaysUpToDate` | Everything Azure has released (a superset of SQL Server 2025) | Never the default |

Changing the policy is one-way: SQL Server 2022 → 2025 → Always-up-to-date. If the instance might move to a newer policy before go-live, target the policy it has today.

Check the policy:

macOS / Linux (bash or zsh) and Windows (PowerShell), with the Azure CLI:

```
az sql mi show --resource-group <resource-group> --name <instance-name> --query databaseFormat --output tsv
```

Windows or macOS with the Az PowerShell module:

```powershell
(Get-AzSqlInstance -ResourceGroupName <resource-group> -Name <instance-name>).DatabaseFormat
```

In the Azure portal: the managed instance → **Settings** → **Maintenance and updates**.

## Features by engine and compatibility level

Use a feature only when the target allows it. Otherwise use the fallback already given in [functions.md](./functions.md) and [syntax-and-plsql.md](./syntax-and-plsql.md).

- **Engine.** The minimum SQL Server engine. Azure SQL Database and Managed Instances on the SQL Server 2025 or Always-up-to-date policy count as 2025.
- **Level.** The minimum database compatibility level, where the feature needs one.

"Verified" rows were checked on SQL Server 2025 CU11 at levels 150, 160 and 170.

| Feature | Engine | Level | Useful for | ⚠️ Gotcha |
|---|---|---|---|---|
| `GREATEST` / `LEAST` | 2022 | – | Oracle `GREATEST` / `LEAST` | Still needs the NULL guard ([semantic-differences §10](./semantic-differences.md#10-greatest--least-with-null)). Verified. |
| `DATETRUNC` | 2022 | – | `TRUNC(d, 'MM')` and similar | Verified. |
| `IS [NOT] DISTINCT FROM` | 2022 | – | NULL-safe comparisons, `DECODE` with NULL search values | Verified. |
| `STRING_SPLIT(s, sep, 1)` (ordinal) | 2022 | – | Splitting with a position | Verified. |
| `LTRIM(s, chars)` / `RTRIM(s, chars)` | 2022 | – | Oracle `LTRIM(s, set)` / `RTRIM(s, set)` | Verified. |
| `TRIM(LEADING \| TRAILING \| BOTH chars FROM s)` | 2022 | **160** | Oracle `TRIM(LEADING c FROM s)` | Syntax error at 150 (verified). |
| `GENERATE_SERIES(start, stop)` | 2022 | **160** | `CONNECT BY LEVEL <= n` row generators | Invalid object name at 150 (verified). |
| `JSON_OBJECT` / `JSON_ARRAY` | 2022 | – | Oracle `JSON_OBJECT` / `JSON_ARRAY` | Verified. |
| `REGEXP_LIKE` | 2025 | **170** | Oracle `REGEXP_LIKE` | It's a predicate, so it goes in `WHERE`, `CASE WHEN`, `CHECK` and similar, not in a select list. Error 195 at 160 (verified). See [regular expressions](#regular-expressions). |
| `REGEXP_REPLACE`, `REGEXP_SUBSTR`, `REGEXP_INSTR`, `REGEXP_COUNT` | 2025 | – | Oracle functions of the same name | Work at every level on a 2025 engine (verified). See [regular expressions](#regular-expressions). |
| `json` data type, `JSON_ARRAYAGG`, `JSON_OBJECTAGG` | 2025 | – | Oracle `JSON` columns (21c+), `JSON_ARRAYAGG` | Verified. |
| `UNISTR` | 2025 | – | Oracle `UNISTR` | Verified. |
| `SUBSTRING(s, p)` without a length | 2025 | – | Oracle `SUBSTR(s, p)` | The `p = 0` and negative-`p` rules in [functions.md](./functions.md) still apply. Verified. |
| `PRODUCT()` aggregate | 2025 | – | `EXP(SUM(LN(x)))` workarounds | Verified. |
| `\|\|` string concatenation | 2025 | – | — | 🔴 **Don't use it for Oracle `\|\|`.** `'a' \|\| NULL` is NULL in SQL Server (verified) but `'a'` in Oracle. Keep `CONCAT()`. |
| `CURRENT_DATE` | 2025 | – | — | 🔴 **Don't use it for Oracle `CURRENT_DATE`.** It returns `date` with no time part (verified), while Oracle's includes the time. Keep the mapping in [functions.md](./functions.md). |
| `sp_invoke_external_rest_endpoint` | 2025 | – | `UTL_HTTP` | Also on Azure SQL Database and Managed Instance. Outbound network access and credentials need setting up. **Refs**: [sp_invoke_external_rest_endpoint](https://learn.microsoft.com/sql/relational-databases/system-stored-procedures/sp-invoke-external-rest-endpoint-transact-sql) |

**Refs**: [What's new in SQL Server 2022](https://learn.microsoft.com/sql/sql-server/what-s-new-in-sql-server-2022) · [What's new in SQL Server 2025](https://learn.microsoft.com/sql/sql-server/what-s-new-in-sql-server-2025) · [REGEXP_LIKE](https://learn.microsoft.com/sql/t-sql/functions/regexp-like-transact-sql)

### Regular expressions

SQL Server's regular expression functions use the RE2 library; Oracle uses POSIX extended regular expressions with extensions. These results were verified on SQL Server 2025 CU11:

| Behaviour | Oracle | SQL Server 2025 | Conversion |
|---|---|---|---|
| Case | Follows `NLS_SORT`; case-sensitive by default | Case-sensitive by default, **even in a `_CI_` collation** | Oracle match parameter `'i'` → flag `'i'`; `'c'` → `'c'` |
| `.` and newline | `.` doesn't match a newline unless `'n'` | Same, unless `'s'` | `'n'` → `'s'` |
| Multiline anchors | `'m'` | `'m'` | Same |
| `'x'` (ignore whitespace in the pattern) | Supported | Not a flag | Remove the whitespace from the pattern |
| Back-reference in the **pattern** (`(a)\1`) | Supported | **Error 19300** | Rewrite without it, or fall back to the pre-2025 approach |
| Back-reference in the **replacement** (`'\2 \1'`) | Supported | Supported | Same |
| POSIX classes (`[[:alpha:]]`) | Supported | Supported | Same |
| `REGEXP_REPLACE` result of `''` | NULL | `''` | Apply the empty-string rule ([semantic-differences §1](./semantic-differences.md#1-empty-string--null)) |

## What the container can't check

The container is SQL Server on Linux, so it accepts some features that the Azure services don't have. For `azure-sql-mi` and `azure-sql-db`, check these points by reading the code. Report every hit as a finding, even when the compile test passes.

| Feature in the converted code | Azure SQL Managed Instance | Azure SQL Database |
|---|---|---|
| Three-part names to another database | ✅ Same instance | ❌ Use elastic query or merge the schemas |
| Linked servers (four-part names, `OPENQUERY`), replacing database links | ✅ SQL Server and Azure SQL targets | ❌ |
| SQL Server Agent jobs, replacing `DBMS_SCHEDULER` / `DBMS_JOB` | ✅ | ❌ Use elastic jobs or Azure Automation |
| CLR assemblies | ⚠️ `CREATE ASSEMBLY FROM <binary>` only | ❌ |
| Database Mail, replacing `UTL_MAIL` / `UTL_SMTP` | ✅ | ❌ |
| `BULK INSERT` / `OPENROWSET(BULK …)`, replacing `UTL_FILE` and external tables | ⚠️ Azure Blob Storage only | ⚠️ Azure Blob Storage only |
| FILESTREAM / FileTable | ❌ | ❌ |
| `USE <database>` | ✅ | ❌ |
| Server-scoped objects (logins, server triggers, `sp_configure`) | ⚠️ Partly | ❌ Use contained database users |
| Clock functions (`SYSDATETIME`, `GETDATE`) | Instance time zone, set at creation | **Always UTC** |
| `READ_COMMITTED_SNAPSHOT` | OFF unless set | ON by default |

**Refs**: [T-SQL differences: Azure SQL Managed Instance](https://learn.microsoft.com/azure/azure-sql/managed-instance/transact-sql-tsql-differences-sql-server) · [T-SQL differences: Azure SQL Database](https://learn.microsoft.com/azure/azure-sql/database/transact-sql-tsql-differences-sql-server)

## Compile test

The validator compiles the converted T-SQL in a disposable SQL Server container. The container runs the target's image, and the test database uses the target's compatibility level and collation. This catches syntax errors, features above the target, and objects that don't create. Two scripts do the same work:

| OS | Shell | Script |
|---|---|---|
| macOS, Linux, WSL, Git Bash | bash or zsh | [scripts/compile-test.sh](../scripts/compile-test.sh) |
| Windows | Windows PowerShell 5.1 or PowerShell 7 | [scripts/compile-test.ps1](../scripts/compile-test.ps1) |
| macOS with PowerShell 7 | `pwsh` | [scripts/compile-test.ps1](../scripts/compile-test.ps1) |

**Requirements.**
- Docker Desktop, running and set to Linux containers. On Windows, use the WSL 2 backend.
- On Apple silicon, turn on *Use Rosetta for x86_64/amd64 emulation*. SQL Server images are amd64-only, and Microsoft doesn't support running them under emulation; it works for compiling, but don't use it for performance tests.
- Windows on Arm isn't supported.
- No host `sqlcmd` is needed: the scripts run `sqlcmd` inside the container, and the container publishes no ports.

### Run it

Run from the repository root. Pass the target's image, compatibility level and collation, then the files relative to `tsql-output/`, in deployment order. When `tsql-output/deploy_all.sql` exists, pass only that file. It includes the others with `:r $(OutDir)/…`, and the scripts set `OutDir`.

macOS / Linux:

```bash
.github/skills/oracle-tsql-reference/scripts/compile-test.sh \
  --image mcr.microsoft.com/mssql/server:2025-latest --compat 170 \
  --collation Latin1_General_100_BIN2 deploy_all.sql
```

Windows (PowerShell):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .github\skills\oracle-tsql-reference\scripts\compile-test.ps1 `
  -Image mcr.microsoft.com/mssql/server:2025-latest -CompatibilityLevel 170 `
  -Collation Latin1_General_100_BIN2 deploy_all.sql
```

- **Execution policy.** `-ExecutionPolicy Bypass` applies only to this one process, because Windows blocks unsigned scripts by default. With PowerShell 7, use `pwsh` instead of `powershell`.
- **One file that needs others.** List the files that create its tables and types first, for example `01_tables.sql 03_procs.sql`. Take the order from the report's dependencies (1.4) or Deployment section.

| Option (bash / PowerShell) | Use |
|---|---|
| `--image` / `-Image` | `testImage` from the target |
| `--compat` / `-CompatibilityLevel` | `compatibilityLevel` from the target |
| `--collation` / `-Collation` | Target collation. Default `SQL_Latin1_General_CP1_CI_AS` |
| `--rcsi` / `-ReadCommittedSnapshot` | `azure-sql-db`, or when the report requires RCSI |
| `--out-dir` / `-OutDir` | Default `tsql-output` |
| `--keep` / `-Keep` | Keep the container to investigate, then remove it with `docker rm -f <name>` |
| `--timeout` / `-TimeoutSeconds` | Seconds to wait for SQL Server to start. Default 300; the first start under emulation can be slow |

The first run downloads the image (1.5–2 GB).

### Read the result

The scripts print each file's `sqlcmd` output, then a summary:

- **Result:** `PASS` or `FAIL`; the run stops at the first failing file.
- **Server:** the exact version and cumulative update.
- **Database:** compatibility level, collation and RCSI.
- **Each file:** `PASS`, `FAIL` or `SKIP`.
- **Object counts:** by schema and type.
- **Unresolved references:** objects that compiled through deferred name resolution, although what they reference doesn't exist.

| Exit code | Meaning | Record in Part 2 |
|---|---|---|
| 0 | Every file compiled | ✅ Compiled, with the counts. Review the unresolved references: each one is a missing dependency or a finding |
| 1 | A file failed | ❌ The first error, as a 🔴 finding |
| 2 | Docker or the container failed, or the database couldn't be created at that compatibility level | ⚠️ Not compiled, with the reason |
| 3 | Wrong arguments | Fix the call and run it again |

If Docker isn't installed or isn't running, don't install or start anything yourself. Record **"Not compiled: Docker not available"** in Part 2, and tell the user how to run the script later.

## Recording the target

- **Evaluation summary (Part 1):** a **Target Platform** line, giving the platform, the update policy for MI, the engine, the compatibility level and the test image. Add the warning when the policy is `unknown`.
- **Output file header:** `Target platform: <label>, compatibility level <n>`.
- **Validation (Part 2):** a **Compile Test** subsection with the image, server version, compatibility level, collation, result, per-file status, object counts and unresolved references.
- **Findings:** any feature above the target, or on the [can't-check](#what-the-container-cant-check) list for the platform.

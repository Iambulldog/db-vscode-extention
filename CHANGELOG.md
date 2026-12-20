# Changelog

All notable changes to DB Connect are listed here. Versions follow [Semantic Versioning](https://semver.org/).

## [0.11.0] - Unreleased

### Added
- **Thai language (ภาษาไทย):** choose **DB Connect: Language / ภาษา…** in the `…` menu of the sidebar. Menus, pages and messages change; your data and SQL stay as they are.
- **Explain Query** (graph button beside Run): shows step by step how the server runs a statement and marks what usually makes it slow, such as reading a whole table. **Run and measure** also runs a query that only reads and shows the real rows and times. MySQL, MariaDB and PostgreSQL.
- **Compare Structure With…** (right-click a database): shows which tables differ from another database, such as development and production, and opens a script with the changes. The script is never run by itself, and whatever would delete something is only a comment in it. MySQL, MariaDB and PostgreSQL.
- **Export and Import Connections** (… menu of the sidebar): take connections to another computer or share them with your team. Passwords are never in the file.
- **Table editor for PostgreSQL** (🔧): columns, types, keys, defaults, identity and comments in a form, as for MySQL. All changes are saved together or not at all.
- **Indexes and foreign keys in the table editor**, also over several columns: add and delete them in the same form.

## [0.10.0] - 2026-12-20

### Added
- **Undo changes of rows** in History of Changes: tick the changes and press **Undo…**. Deleted rows come back, edited rows get their old values and added rows are deleted. You see every row and the SQL first, and can open it as a script instead. MySQL, MariaDB and PostgreSQL.
- **Load all** in History of Changes loads up to 10,000 changes at once.
- **Search in the sidebar:** a search row in the tree at each level (connections, databases of a connection, tables of a database) that filters the rows below it, and 🔍 or Cmd/Ctrl+F to find any connection, database or table by its name.
- **Column widths:** drag the edge of a column title in any table. A double-click fits the column to its values.

### Changed
- **The sidebar shows an icon for each kind of database**, such as an elephant for PostgreSQL and a dolphin for MySQL. Green still means connected and red production.
- **The status bar** shows only the mark of DB Connect.

### Fixed
- **Sessions and Running Queries** on SQL Server could fail with "datediff function resulted in an overflow" when another session had just connected.

## [0.9.1] - 2026-12-20

### Changed
- **History of Changes:** choose a column to see only the edits that changed it. Before, the column did nothing until a value was typed.

## [0.9.0] - 2026-12-19

### Added
- **History of Changes** (right-click a connection, database or table): choose a database, table and time, and search for a value. It shows what was inserted, updated and deleted, with the values before and after. MySQL and MariaDB read it from the binary log; PostgreSQL records it with a trigger that you turn on per table.
- **Binary Log / WAL** (right-click a connection): the state of the log. For MySQL and MariaDB its format and how long files are kept can be changed. Files are never deleted from here.
- **Export with Log Position** in Export on Server, for MySQL and MariaDB.

## [0.8.0] - 2026-12-19 (released together with 0.9.0)

### Added
- **Suggestions in the query editor:** tables, columns (also after an alias such as `u.`) and keywords; collections and fields for MongoDB.
- **Sessions and Running Queries** (right-click a connection): what runs on the server, for how long and who waits for whom, with **Stop query** and **End session**. MySQL, MariaDB, PostgreSQL and SQL Server.
- **Foreign keys:** click ↗ in a cell to open the row it refers to, and ← to return.
- **DB Connect in the status bar** opens the sidebar.

### Changed
- **Tables, inspectors and the sidebar no longer wait for a long query** on the same connection. They use an extra connection while it runs.

## [0.7.1] - 2026-12-19

### Fixed
- **The sidebar could stay empty** below a database without saying why: while a long query ran on the same connection, or after the connection broke without a sign, for example when the computer slept. The lists now use a second connection while a query runs, a silent connection is replaced after about 10 seconds, and a list that does not arrive shows a message.

## [0.7.0] - 2026-12-19

### Added
- **Production** connections are marked in red, and changes are confirmed before they run, with a warning for `DELETE` or `UPDATE` without `WHERE`, `DROP` and `TRUNCATE`.
- **Read-only** connections refuse every change.
- **Stop** a running query, in the editor, above a table or in the notification.
- **Query History** and **Saved Queries**.
- **SSH login as in the terminal:** names from `~/.ssh/config`, the SSH agent, and jump hosts.
- **Import and Export on Server without SSH settings** when VS Code already runs on that machine, for example in a Remote-SSH window.

### Changed
- **Find databases…** in the connect form (before: Find in Docker…) also lists databases that run on the machine without Docker.
- The extension is one file now, so it installs faster and takes much less space.
- Every release is tested with MySQL, MariaDB, PostgreSQL, SQL Server, MongoDB and Redis on Linux before it is published.

### Not yet checked
- Windows.

## [0.6.1] - 2026-12-19

### Added
- **Find in Docker…** in the connect form: choose a database container, also over SSH or in a Remote-SSH window. Its address is looked up at each connect.

### Fixed
- **Server Jobs** could show a job as "ended without a result" when it finished at the moment the page was refreshed.

## [0.6.0] - 2026-12-19

### Added
- **Folders** for connections in the sidebar: make, rename and delete them, and drag connections into them.
- **Inspector** for databases and tables, with tabs.
- **Table editor and schema editor** for MySQL and MariaDB, with a preview of the SQL.
- **Statement box above a table**, with suggestions for columns, tables and keywords. A filter stays after you save rows.
- **Sort and search a table** (MySQL, MariaDB, PostgreSQL): click a column name to sort, or search all columns. Both cover the whole table, and rows stay editable.
- **Add rows in the grid** (MySQL, MariaDB, PostgreSQL, SQL Server, Oracle): fill in the empty last row. New rows and changes are saved in one transaction.
- **Export and import** for every database: tables as CSV, JSON or SQL, whole databases as SQL (JSON for MongoDB and Redis), and SQL files.
- **Import and export on the server** over SSH for large MySQL, MariaDB and PostgreSQL databases: the work goes on when VS Code is closed, with progress, log, stop and download.
- SQL files of any size can be imported; they are read in parts.
- **Right-click menu in the grid:** edit long values, set NULL or a function, delete rows, load and save files, copy and paste values and rows, change case. Right-click used to set NULL at once; it now opens the menu.
- **Redis key browser:** keys grouped by `:`, with add, edit, rename, time limit and delete.
- **MongoDB document browser:** documents, aggregation, schema, indexes and validation.
- **PostgreSQL object tree:** schemas, tables, views, functions, types, extensions and more. Click a function to open its source.

### Fixed
- **PostgreSQL showed an empty database** when the user had no permission on its tables. They are now listed and marked "no permission". Materialized views are listed too.
- Double-clicking a value with line breaks no longer removes them. It opens a larger editor.
- Empty lists in the sidebar now say that there is nothing, instead of showing a blank row.

### Not yet checked
- Export and import on real SQL Server, Oracle and MariaDB servers. Try them on a test database first.
- Import and export on the server with a Linux host, with Docker, and with MySQL or MariaDB. They were tested over SSH with PostgreSQL on macOS.
- Windows.

## [0.5.1] - 2026-12-19

### Important: upgrade from 0.5.0

**0.5.0 may have changed the wrong row or the wrong database. Update to 0.5.1, and do not use 0.5.0 to change data.** In 0.5.0:

- A `USE other_db` line in a script could change where later statements ran, so an `UPDATE` or `DELETE` could hit a different database than the one shown in the status bar.
- Redis edits could be written to a different database index after a `SELECT` in the same query window.
- Large numeric keys could match a neighbouring row (for example, an id ending in 993 could be saved to 992).
- Saving from the grid could be affected by a transaction you had open in the query window.
- A password could appear in Action Output, for example in a `CREATE USER` or `SET PASSWORD` statement.

If you already changed data with 0.5.0, check the rows you edited.

The GitHub Release for 0.5.0 is still available for download.

### Fixed
- **Wrong database:** a `USE` (MySQL/MariaDB, SQL Server) or `SELECT n` (Redis) in a script now applies to the rest of that run. The next run starts from the database the query window was opened with, so one script cannot change the database of another. A reconnect no longer reuses an old database name.
- **Ask for a database:** running a query file with no database selected asks you to pick one first.
- **Stuck locks:** if another session holds a lock on the row you are saving, the save stops waiting after a short time instead of hanging: about 10 seconds on MySQL/MariaDB and SQL Server, and 5 seconds on Oracle. The message says that another session may be holding a lock, for example an unfinished transaction in another window.
- **Unknown result on COMMIT:** if the connection drops or times out during `COMMIT`, the message says the result is **unknown** and asks you to check the data. It no longer says the rows were not saved, because the server may have committed them.
- **Grid saves and open transactions:** the grid saves on its own connection, so an open `BEGIN` in your query window is not committed by a grid save and is not lost by a grid save.
- **PostgreSQL connections per database:** each database you open has its own connection. An error in one database's transaction does not affect the others.
- **PostgreSQL lost connection with an open transaction:** if the server drops the connection while a transaction is open, the extension warns that the uncommitted work is gone. The statement that hit the lost connection, and the rest of that run, are not run, and `COMMIT` does not report success. The warning stays until your next statement, and it is kept even if the extension reconnects in between. Run the statement again and the extension reconnects. Closing the connection yourself clears the warning. Without an open transaction, the extension reconnects as before.
- **PostgreSQL error inside a transaction:** a typo inside an open transaction no longer drops the connection. The rest of the transaction stays usable, so you can run `ROLLBACK`.
- **SQL Server:** opening, refreshing or counting a table no longer hangs when another session holds a lock. If a save succeeds but the table cannot be reloaded, the message says the save was done and the view could not be refreshed.
- **Batch rollback:** on MySQL/MariaDB, PostgreSQL, SQL Server and Oracle, a multi-row save rolls back fully if one row fails. MongoDB and Redis cannot roll back, so the message lists the rows already saved.
- **Row checks:** a save that changes more than the expected row count is rolled back on SQL databases.
- **Large keys and wrong rows:** keys that cannot be matched exactly (floating-point, some decimal and timestamp keys) make the table read-only and show the reason.
- **Redis:** setting NULL no longer stores the text `null`; a key deleted by someone else is not recreated; only string keys and hash fields can be edited. A key or field that changed since you opened it is reported as changed, and nothing is written.
- **Same table name in two schemas:** the grid uses the full schema and table name.
- **Statement splitting:** statements are split by each database's rules, including Redis single-line commands, PostgreSQL `$$` bodies, SQL Server `GO` and procedures, and Oracle PL/SQL blocks ending with `/`. A comment that contains SQL is not run on SQL Server.
- **Alter Table:** a table name that would hide extra SQL (containing `;`, `--`, `/*` or `*/`) is refused.
- **Oracle schema:** when the schema name is the same as the service name, the extension checks whether that schema exists and uses it only if it does. Otherwise it uses the connected user.
- **Passwords in Action Output:** more password forms are hidden, including `CREATE/ALTER USER`, `SET PASSWORD`, `IDENTIFIED BY`, `AUTH`, and passwords inside URLs. Redis key names that look like secrets (for example `otp`, `api_key`, `credential`) have their values hidden.
- **Sensitive column values** are not written into the Action Output log for UPDATE statements.
- **Oracle compile warning:** if a stored program compiles with errors, the extension shows a warning and writes the first errors to Action Output.
- **Error text:** a passwords-related error no longer hides the `(using password: YES/NO)` detail.
- **MySQL certificate name:** when verifying a certificate, the server name is checked, and an IPv4 address is checked too.
- **MongoDB:** collection names are passed as plain names, not built into a query string. Numbers keep the field's current type (int, long, double or decimal).
- **MongoDB login:** connections saved before the Auth database field existed retry once with `admin`.
- **Warnings:** SQL Server connections saved without encryption show a warning once per connection, with an Edit button. Certificate errors show a hint on what to change.
- **Publishing:** the publish workflow uses Node 22 and a fixed `vsce` version (4.1.1).

### Added
- **Table Inspector** (ℹ icon on a table): columns, types, nullability, keys and row count (SQL databases).
- **Alter Table (script)** (🔧 icon on a table): an SQL file with example `ALTER TABLE` statements (add, rename and drop a column). Each statement is commented out. Remove the leading `--` from the one you need, select it and press Cmd+Enter. Nothing runs until you do.
- **Copy Name** on a table (right-click).
- **SSL on by default** for new connections. The certificate is checked unless you tick **Accept a self-signed certificate**.
- **Auth database** field for MongoDB (default `admin`).
- **SSH host fingerprint check:** the first connection asks you to trust the server's fingerprint. A changed fingerprint stops the connection with a warning. **DB Connect: Forget a Trusted SSH Server** clears a remembered server, and the next connection asks again.
- **Read-only reasons:** the grid states why a table cannot be edited (no primary key, key cannot be matched exactly, storage engine cannot undo a failed save, Redis type not supported).

### Changed
- New connections use SSL and certificate checking by default.
- The **Action Output** Clear button resets the expand button correctly.
- Query results from **New Query** are read-only and say so.

### Known limitations (still open in 0.5.1)

**Data and saving**
- **MongoDB and Redis batch saves cannot be rolled back.** If one row fails, the message lists the rows already saved.
- **MySQL/MariaDB:** if you have an open transaction that has already read the table, a save from the grid is stored correctly, but the grid keeps showing the old value until you `COMMIT` or `ROLLBACK` and open the table again.
- **Redis `MULTI`:** while a `MULTI` you started is still open, the key list can show a false key named `U`, tables cannot be opened, and commands the extension sends are queued into your `MULTI`. Run `EXEC` or `DISCARD` before using the list or the grid.
- **MongoDB:** a number typed into a field that the document does not have is stored as text. Numbers typed into a field that already has a value keep that field's type.
- **MyISAM and other non-transactional tables** are read-only.
- **Tables with a floating-point or hard-to-match key** are read-only, by design.
- **Oracle:** a table whose key is a `DATE` or `TIMESTAMP` column is read-only, and `DATE` cells cannot be edited in the grid.

**Running scripts**
- **Statement splitting** has known gaps:
  - MySQL: a `CREATE PROCEDURE` with `BEGIN ... END` may be cut in the wrong place.
  - SQL Server: a `CREATE VIEW` followed by a `SELECT` needs a `GO` line between them. Without one, they are run as one batch.
  - SQL Server: a `DECLARE` followed by two `SELECT` statements shows only the first result.
- **PostgreSQL:** a `CREATE FUNCTION ... BEGIN ATOMIC` statement cannot be run, because the splitter may cut it in the wrong place.
- **Oracle:** a comment between `CREATE ... OR REPLACE` and the rest of the statement makes it fail.
- **Redis:** a `;` at the end of a command is kept as part of the value.
- **Stored procedures without an end marker:** on SQL Server, a procedure without a closing `GO`, and on Oracle, a PL/SQL block without a closing `/`, runs to the end of the file.
- **PostgreSQL:** using several databases at once opens several connections.
- **PostgreSQL:** after `DROP DATABASE` on a database you had opened, the extension says the database is in use. Use **Refresh All** first.
- **SQL Server:** the table list can wait more than 30 seconds if another session is creating a table at the same time.
- **SQL Server:** long decimal values are shown rounded. The grid does not write the rounded value back.
- **Action Output:** there is no option yet to leave a command out of the log.

**Connections and security**
- **MySQL/MariaDB over an IPv6 address:** the certificate name check is not tested.
- **Oracle (thin mode)** does not check the certificate, and the self-signed certificate option does not apply to it.
- The **Auto-update** button downloads the `.vsix` without checking a SHA-256 checksum. Install from the Marketplace, or check the file yourself, until this is fixed.
- A wait for the SSH fingerprint prompt still counts toward the connect timeout.
- If you open two SSH connections at once, the fingerprint question can appear twice.
- `publish.yml` does not yet pin actions to a commit SHA.

### Not yet tested

The items below have not been run against a real database or a real VS Code window in the final 0.5.1 build. Treat them as unconfirmed until a later release says otherwise.

- **VS Code window:** the Action Output panel, the Apply and Discard dialogs, the SSH fingerprint prompt, the Forget command, and the update check have not been checked in a real VS Code window.
- **PostgreSQL over SSH:** the lost-connection warning has not been checked through an SSH tunnel.
- **MySQL/MariaDB:** the certificate name check through an SSH tunnel and over IPv6. A grid save made while the query window has an open transaction. The MyISAM read-only rule on a live server.
- **Oracle:** batch rollback when one row fails, on the final build.
- **MongoDB:** number typing in fields, plain JSON commands, and collection names with quotes or backslashes.
- **Redis:** the "changed since you opened it" message.
- **Passwords in Action Output:** the masking rules were checked in the code and in an offline run, not in the VS Code window.
- **Auth database retry:** connections saved before the Auth database field existed.
- **Other systems:** MariaDB, Windows, and two people editing the same row at the same time.

## [0.5.0] - 2026-12-18

### Added
- **SQL Server** (port 1433), **Oracle** (port 1521, use the service name as Database) and **Redis** (port 6379, Database is the index 0–15).
- **Editable table grid:** double-click a cell to edit, right-click to set NULL. Changes are not written until you press **Apply** and confirm. **Discard** undoes them.
- **Action Output** panel at the bottom: logs each action with time, response and duration; expandable rows, Expand all / Collapse all and Clear.

### Known problems
- Editing can write to the wrong row or database in some cases (see 0.5.1). **Update to 0.5.1.**

## [0.4.0]

### Added
- Publisher `iambulldog`, MIT license, and repository metadata for the Marketplace.
- Release workflow `.github/workflows/publish.yml` for Marketplace publishing (trusted publishing).

### Changed
- Publisher changed from `local` to `iambulldog`.

## [0.3.5]

### Changed
- The extension runs where the window runs; remote windows use the remote machine (`extensionKind: ["workspace"]`).

## [0.3.4]

### Fixed
- Force the extension to run on the local (UI) side.

## [0.3.x] and earlier

- Early versions: sidebar tree, connect form, table preview, New Query with Cmd/Ctrl+Enter, MySQL/MariaDB/PostgreSQL drivers, MongoDB queries, SSH tunnel, update check, and sidebar icon.

# DB Connect

VS Code extension: a database client for MySQL, MariaDB, PostgreSQL, SQL Server, Oracle, MongoDB and Redis, with an optional SSH tunnel.

> If you still use 0.5.0, update it: it may have changed the wrong row or the wrong database. See the [CHANGELOG](CHANGELOG.md), which also lists what is not yet tested.

## Supported databases

| Database   | Default port | Notes |
|------------|--------------|-------|
| MySQL      | 3306         | |
| MariaDB    | 3306         | Same driver as MySQL. |
| PostgreSQL | 5432         | One connection per database you open. |
| SQL Server | 1433         | |
| Oracle     | 1521         | Put the service name (e.g. `FREEPDB1`) in **Database**. No Oracle client install needed. |
| MongoDB    | 27017        | Collections appear as tables. See [MongoDB queries](#mongodb-queries) and [Auth database](#mongodb-auth-database). |
| Redis      | 6379         | **Database** is the index (0–15). Run commands such as `GET key` in a `.redis` file. |

Changing the **Server Type** tab in the connect form switches the default port automatically.

## Features

- **Sidebar tree:** Connection → Database → Table/Collection → Column. Each kind of database has its own icon: green means connected, red means production. Primary-key columns show a key icon. PostgreSQL shows Databases → Schemas → Tables, Views, Functions and more; Redis keys are grouped by `:`.
- **Find databases…** in the connect form lists the databases that run on your SSH server, or on the machine of the VS Code window (the remote one in a Remote-SSH window): Docker containers, and programs with an open port. Without administrator rights the type can be a guess from the port number. For a container, the address is looked up each time you connect, so it still works after the container got a new IP. A published port is not needed on Linux. Your user must be allowed to use `docker`.
- **Folders:** **New Folder** above the sidebar makes a folder for connections. Drag a connection into it, or right-click and choose **Move to Folder…**. Drop it on the empty part of the sidebar to take it out. Deleting a folder keeps its connections.
- **Connect form:** Name, Folder, Server Type, Host, Port, Username, Password, Database, Socket Path, Timeout, SSL, and an optional SSH tunnel. **Test Connection** checks the settings before you save.
- **Production and read-only:** mark a connection as production, or refuse every change. See [Protecting real data](#protecting-real-data).
- **Secure passwords:** database and SSH passwords are stored in VS Code SecretStorage, never in settings. When editing, leave the password field empty to keep the saved one.
- **Table preview:** click a table to see its first rows (default 100, change with `dbConnect.pageSize`). Change the statement above the rows and press **Cmd/Ctrl+Enter** to filter or sort. Column names, tables and keywords are suggested while you type (**Tab** accepts, **Ctrl+Space** or **Alt+Space** asks). Rows stay editable on MySQL, MariaDB and PostgreSQL while the statement reads `SELECT *` from that table with only `WHERE`, `ORDER BY` or `LIMIT`.
- **New Query:** open an SQL editor and press **Cmd+Enter** (Mac) or **Ctrl+Enter** (Windows/Linux). It runs the selected text, or the whole file if nothing is selected. Statements are split on `;`, skipping semicolons inside strings and comments. The splitter follows each database's rules, for example `GO` batches in SQL Server, `/` ends a PL/SQL block in Oracle, and `$$` bodies in PostgreSQL.
- **Suggestions in the query editor:** tables, columns and keywords appear while you type. After `u.` you get the columns of the table that `u` stands for, and after a schema or database its tables. In a `.mongo` file: collections, methods and field names. The editor needs a connection: open it with **New Query**, or choose one in the status bar.
- **Work while a query runs:** the sidebar, tables and inspectors use an extra connection while a long query runs, so you need not wait for it. Up to three extra connections are opened, and closed again when they are not used. They do not see changes your query has not committed. Another query editor on the same connection still waits, because the editors share one session.
- **Follow a foreign key** (MySQL, MariaDB, PostgreSQL, SQL Server): click **↗** in a cell, or right-click it and choose **Open row in …**. The **←** button takes you back.
- **Sessions on the server:** see [Sessions and running queries](#sessions-and-running-queries).
- **History of changes, binary log and WAL:** see [History of changes](#history-of-changes).
- **Status bar:** **DB Connect** at the bottom of the window opens the sidebar.
- **Stop a query:** press the ⏹ button of the editor, **Stop** above a table, or **Cancel** in the notification that appears after a moment. With Redis the connection is closed and opened again.
- **Search in the sidebar:** every list in the tree begins with a search row: **Search connections…** at the top, **Search databases…** in a connection and **Search tables…** in a database (in PostgreSQL, in the Tables folder of a schema). Click it and type: that list shows what fits from the first letter on, with names that begin with it at the top. **Enter** opens the first one. The list stays filtered after the box closes, until you press **✕** on its row.
- **Find anything** (🔍 at the top, or Cmd/Ctrl+F in the sidebar): one box for connections, databases and tables together; add a second word to narrow it down, such as `orders shop`. Databases and tables are found in connections that are connected (in PostgreSQL, tables of the first 20 databases). Redis keys have their own search in the key browser.
- **Column widths:** drag the edge of a column title in any table; a double-click fits it to its values.
- **Query history and saved queries:** **DB Connect: Query History** lists what you ran, and **Save Query…** keeps a query under a name. A chosen query is opened, not run. Queries that look like they hold a password are never kept. Set `dbConnect.queryHistorySize` to 0 to turn the history off.
- **Database choice before running:** if a query file has no database selected, the extension asks you to pick one first.
- **Database changes inside a script:** a `USE other_db` (MySQL/MariaDB, SQL Server) or `SELECT n` (Redis) line changes the database for the rest of that run only. The next run starts from the database the window was opened with.
- **Inspector** (ℹ icon on a database or table): tabs with details, columns, indexes, triggers, views, routines, grants, foreign keys, partitions and DDL. All tabs on MySQL/MariaDB; no Events or DDL on PostgreSQL; a short version on SQL Server and Oracle. Row counts are estimates on MySQL and PostgreSQL, so large tables open quickly.
- **Table editor** (🔧 icon, MySQL, MariaDB, PostgreSQL): change columns, types, keys, defaults, comments, indexes and foreign keys in a form; on MySQL and MariaDB also the order of columns and the table and schema options. The SQL is shown before you confirm it. A column that uses an option the form cannot keep is locked, and nothing runs if the table changed after you opened it. On PostgreSQL everything is saved together or not at all. An existing index or foreign key can only be deleted; to change one, delete it, press **Apply**, and add it again.
- **Explain Query** (graph button of the editor, MySQL, MariaDB, PostgreSQL): see [Why a query is slow](#why-a-query-is-slow).
- **Compare two databases** (right-click a database): see [Comparing two databases](#comparing-two-databases).
- **Export and import connections:** **Export Connections…** in the **…** menu above the sidebar writes the ones you choose to a file, and **Import Connections…** adds them on another computer. The file holds addresses and user names but never passwords; type those afterwards with **Edit Connection**. Importing changes nothing that is already there.
- **Alter Table script** (🔧 icon, SQL Server, Oracle): opens a new SQL file with commented example statements. Nothing runs until you remove the `--`, select the statement and press **Cmd+Enter**.
- **Redis keys** (click a key, or ℹ on a database): browse keys as a tree, filter by name or type, add, edit, rename and delete keys and entries, and set a time limit. Deleting a group deletes the keys listed in it, after you confirm. Binary values are read-only.
- **MongoDB documents** (click a collection): filter, sort and page through documents; add, edit, clone and delete them; update or delete everything that matches a filter; export to JSON. Further tabs run an aggregation, analyze the schema, and manage indexes and the validation rule. Number types (Int32, Long, Double) are kept when you save.
- **Copy Name** (right-click a table): copies the table name.
- **Edit table data:** see [Editing rows](#editing-rows).
- **Action Output** panel: see [Action Output](#action-output).
- **Update check:** on startup the extension checks GitHub Releases for a newer version (see [Updates](#updates)).

## Language

DB Connect speaks English and Thai (ภาษาไทย). Choose **DB Connect: Language / ภาษา…** in the `…` menu of the sidebar or in the Command Palette, then reload the window. Menus, pages and messages change. Names and values of your databases, SQL, the answers of the server and some technical words stay as they are.

## Protecting real data

Two choices in the connect form, under **Safety**:

- **Production** marks the connection in red in the sidebar, the status bar and on its pages. Before a statement that changes data or structure runs, you see it once more and confirm it. A `DELETE` or `UPDATE` without `WHERE`, a `DROP` and a `TRUNCATE` get an extra warning.
- **Read-only** refuses every change: in queries, tables, imports, the Redis and MongoDB browsers, and Server Jobs imports. On MySQL, MariaDB, PostgreSQL and Oracle the server is also asked for a read-only transaction, so a function that writes is refused too. On SQL Server, MongoDB and Redis only DB Connect checks the statement.

Both are a safety net against mistakes. For real protection, use a database user that may only read.

## Why a query is slow

Put the cursor in a statement (or select it) and press the graph button beside Run. The page lists the steps of the server, the deepest ones first to run, with the table, the index and the number of rows it expects.

- **⚠** marks what usually costs time: a large table that is read from start to end, sorting on disk, a join without an index, or old statistics.
- This does not run the statement, so it is safe for `UPDATE` and `DELETE` too.
- **Run and measure** runs the query and shows the rows and times that really came. It is offered only for statements that read, in a read-only transaction, and stops after a minute. MySQL needs version 8.0.18 for it.

## Comparing two databases

Right-click a database, choose **Compare Structure With…**, then the connection and the database to compare with. Both must be of the same kind (MySQL, MariaDB or PostgreSQL).

- The list shows tables that are missing, extra or different, and what differs. **Swap** turns the direction around.
- **Open script** puts the SQL for the ticked tables in an editor. Nothing runs by itself: read it, make a backup, then run it yourself.
- Whatever would delete a table, column, index or key that exists only in the second database is written as a comment. An index or key that has the same name but is different is replaced.
- Only tables are compared, not views, functions, triggers, user types or rows. A column type that changes can fail or lose detail if the rows do not fit.

## Sessions and running queries

Right-click a connection and choose **Sessions and Running Queries** (MySQL, MariaDB, PostgreSQL, SQL Server). The page shows what every program runs on the server, for how long, and which session waits for which. It refreshes every 3 seconds while it is open.

- A session that blocks others is at the top, also when it only left a transaction open.
- **Stop query…** ends the statement and keeps the connection. SQL Server does not have this; there you can only end the session.
- **End session…** closes the connection of that program. Its changes that were not committed are undone.
- You confirm both first. Nothing is stopped when the query you saw has finished in the meantime. On a read-only connection the buttons are missing.
- Without extra rights you see only your own sessions: `PROCESS` on MySQL and MariaDB, `pg_read_all_stats` on PostgreSQL, `VIEW SERVER STATE` on SQL Server.
- MariaDB does not say which session holds up an `ALTER TABLE`; the state shows only that it waits.

## History of changes

Right-click a connection, a database or a table and choose **History of Changes** to see what was added, edited and deleted, with the values before and after.

- Choose the **Database**, the **Table** (or all tables) and the **Time** at the top. The list changes at once.
- To find something, type it under **Value** and press **Enter**, for example an id or a name. The whole time you chose is searched, not only what is on the screen, and what was found is marked. **Change** shows only added, edited or deleted rows, and **Whole value** finds `5` but not `15`. **Clear filters** shows everything again.
- To follow one column, choose it under **Column**. You then see only the edits that gave it another value. Type a **Value** too to find edits from or to that value. Untick **Only when it changed** to find every change of rows that hold the value in that column, for example all changes of `id` 5.

**Undo wrong changes:** tick them in the list (Shift+click ticks a range, the box at the top ticks all, **Load all** loads up to 10,000) and press **Undo…**.

- Deleted rows come back, edited rows get their old values, and added rows are deleted. Nothing happens before you have seen every row and confirmed it. **Open as script** puts the SQL in an editor instead.
- The rows are compared with what is in the table now. A value that was changed again later stays, unless you choose **Overwrite it**. Changes that cannot be undone are listed with the reason.
- Everything is saved or nothing. If a row changes between the list and your confirmation, nothing is done and you get a new list.
- The table needs a primary key, and on MySQL and MariaDB the InnoDB engine. `TRUNCATE`, `DROP` and changes made before a table was altered cannot be undone here.
- MySQL and MariaDB do not write rows to the log that a foreign key deleted or changed by itself (`ON DELETE CASCADE`), so these do not come back. PostgreSQL records them if their table is recorded too.
- Columns that you left out in PostgreSQL get their default value when a deleted row comes back. Triggers of the table run as for any other change.

**MySQL and MariaDB** read it from the binary log of the server. Nothing is installed.

- The binary log must be on, with `binlog_format = ROW` and `binlog_row_image = FULL`. MySQL 8 does this by default; MariaDB does not.
- Your user needs `REPLICATION SLAVE` and `REPLICATION CLIENT`. With them it can see the changes of every database on the server.
- The log holds the number of the session, not the name of the user. `TIMESTAMP` values are shown in UTC.
- The history goes back as far as the server keeps its files. If a table was altered later, the older changes are shown without column names instead of guessed ones.

**PostgreSQL** keeps no readable log, so a trigger records the tables that you choose: choose the table and press **Turn on…**. Recorded tables are marked in the list. The full SQL is shown before it runs.

- Only changes after that moment are recorded, with the database user. `TRUNCATE` is recorded without the values.
- Everything is stored in the schema `dbconnect_history` of the same database. Your table keeps its structure. Other users cannot read the history, but whoever makes a backup of the database has it too.
- You can leave out secret columns such as passwords. If you rename such a column later, turn the history off and on again, or its values are recorded under the new name.
- Every changed row costs one more write. If the history cannot be written, the change itself fails too, so do not use it for tables that are written to very often.
- **Turn off…** asks whether the history is kept. **Delete old entries…** frees space; nothing is deleted by itself.
- It needs PostgreSQL 11 or later, the owner of the table, and the right to create a schema.

**Binary Log / WAL** (right-click a connection) shows the state of the server:

- **MySQL, MariaDB:** whether the log is on, its format, its files and their size, and how far back it goes. You can change the format and the number of days, and start a new file. DB Connect never deletes these files: a setting that would make the server delete some at once is refused. Later the server itself deletes files that are older than the number of days. Turning the log on needs the configuration file and a restart; the page shows the lines. MariaDB and MySQL 5.7 forget the other settings at a restart, so the page shows the lines for these too.
- **PostgreSQL:** the WAL level, archiving and its last failure, the space used, and replication slots that hold files back. This page changes nothing.

## Export and import

| | One table | Whole database | Import |
|---|---|---|---|
| MySQL, MariaDB, PostgreSQL | CSV, JSON, SQL | SQL: structure, data or both | CSV or JSON into a table; SQL file into a database |
| SQL Server, Oracle | CSV, JSON, SQL | SQL: structure, data or both | CSV or JSON into a table; SQL file into a database |
| MongoDB | JSON, with the filter of the page | JSON: documents, indexes and options | JSON into a collection or a database |
| Redis | JSON, one key | JSON, all keys with their time limits | JSON into a database |

- **Right-click a table:** **Export Data…** and **Import Data…**. For MongoDB this opens the collection, where both buttons are.
- **Right-click a database:** **Export Database…** and **Import File into Database…**.
- **Export…** above a result saves the rows shown. For a table you can also choose all rows; on MySQL, MariaDB and PostgreSQL your filter, search and order are kept.
- **CSV for Excel** is the same file with a mark that makes Excel read Thai and other languages correctly.

**CSV and JSON import**

- The first line of a CSV file must hold the column names. Columns that the table does not have are ignored, and you see the list before anything is written.
- An empty cell is `NULL`; `""` is empty text. The file must be UTF-8.
- All rows are imported in one transaction. If one row fails, nothing is imported.
- On MySQL, MariaDB and PostgreSQL you choose what happens to rows whose key already exists: stop, skip or update.
- JSON cannot tell a JSON `null` value from an SQL `NULL`. Use CSV or SQL when that matters.

**SQL files**

- You see how many statements there are, and which ones delete or change things, before the file runs.
- On PostgreSQL a file without its own `BEGIN`/`COMMIT` is saved completely or not at all. On the other databases the statements before an error stay.
- A file from `pg_dump` must be made with `--inserts`, without the lines that start with a backslash.
- Each exported database file says in its first line what it does not include, such as users and permissions. It is not a replacement for the backup tool of your server.
- SQL and CSV files of any size can be imported; they are read in parts. One statement in an SQL file can have 256 MB at most, and your server may allow less (`max_allowed_packet` on MySQL). JSON files can have 100 MB.

## Large databases: run on the server

For a database of many gigabytes, let the server do the work. No commands to type and no `tmux` needed: the work goes on when you close VS Code or lose the connection.

Available for MySQL, MariaDB and PostgreSQL. The work runs on the SSH server of the connection. Without an SSH tunnel it runs on the machine of the VS Code window, which is the remote one in a Remote-SSH window (not on Windows). Right-click a database:

- **Import on Server…** takes a file from your computer, or one that is already on the server. A file from your computer is sent first; if that breaks off, choose the same file again and it continues. Keep VS Code open until the file has arrived.
- **Export on Server…** writes a compressed file on the server (`.sql.gz`, or the `pg_dump` custom format for PostgreSQL). You can download it or import it again from the same menu.
- **Export with Log Position** (MySQL and MariaDB with a binary log) also writes the position in the binary log into the file and the job log. It is needed to bring a database back to a point in time after the backup. Writing to the server stops for a moment when it starts. The user needs `RELOAD` and `REPLICATION CLIENT`.
- **Server Jobs** shows the progress and the log, and lets you stop a job, download an export or delete old files.

Good to know:

- The server needs `mysql` and `mysqldump`, or `psql`, `pg_dump` and `pg_restore`: on the server itself, or in the Docker container of the database. Your SSH user must be allowed to use `docker` for that. DB Connect logs in with them first and checks that it is the same database server as in the sidebar.
- Accepted files: `.sql`, `.sql.gz`, `.sql.zst`, and for PostgreSQL also files and folders from `pg_dump`.
- A PostgreSQL script is saved completely or not at all. With MySQL, and with files from `pg_dump -Fc` or `-Fd`, what was imported before an error stays.
- MySQL imports run over one connection and cannot continue after an error. For very large MySQL databases MySQL Shell is faster.
- The percentage is shown on Linux servers. With SSL on, the connection on the server is encrypted but the certificate is not checked.
- Files are kept in `~/.dbconnect` on the server, readable only by your SSH user. The database password is never written there.

## Sorting and searching a table

On MySQL, MariaDB and PostgreSQL, in a table opened from the sidebar:

- **Sort:** click a column name. The first click sorts ascending, the second descending, the third removes the order. The `ORDER BY` in the statement box changes with it.
- **Search:** type in the search box and press **Enter**. It finds rows that contain the text, in all columns or in the one you choose. Upper and lower case are treated the same. Binary columns are not searched.

Both run on the server, so they cover the whole table and not only the rows on screen. A search cannot use an index, so it can take long on a very large table; add a `WHERE` in the statement box to narrow it first. Both need a statement that reads all columns of the table, with only `WHERE`, `ORDER BY` or `LIMIT`. Apply or discard your changes before you sort or search.

## Editing rows

1. Open a table from the sidebar.
2. Double-click a cell and type the new value.
3. Right-click a cell and choose **Set to NULL** to store `NULL`.
4. Changed cells turn green. Nothing is written yet.
5. Press **Apply N changes…** and confirm in the dialog. Press **Discard** (or Esc) to drop the pending changes.

**Adding rows** (MySQL, MariaDB, PostgreSQL, SQL Server, Oracle): the last row of the table is empty. Double-click a cell in it, or press **Add row**, and type the values. **Tab** goes to the next cell. Another empty row appears when you start typing. A cell that shows *default* is left out, so the database uses its default or the next number. New rows are saved together with your other changes when you press **Apply**. Binary columns cannot be filled in here. For Redis and MongoDB, use the add button in their own pages.

**Requirements and limits:**

- **Primary key required.** A table without one is read-only, and the grid shows: *"This table has no primary key, so a row cannot be identified safely."*
- **Keys that cannot be matched exactly** make the table read-only, with a reason shown. Examples: a floating-point key, or a key whose value cannot be read back exactly (such as a SQL Server decimal key, or a `DATE` or `TIMESTAMP` key in Oracle).
- **Storage engines (MySQL/MariaDB):** a table whose engine cannot undo a failed save (for example MyISAM) is read-only, with a reason shown.
- **Several rows at once:** on MySQL/MariaDB, PostgreSQL, SQL Server and Oracle, a batch is saved in one transaction. If one row fails, the whole batch is rolled back.
- **MongoDB and Redis:** a batch cannot be rolled back. If a row fails, the message lists the rows that were already saved.
- **Saving uses its own connection.** An open transaction in your query window (for example a `BEGIN` you have not finished) is not included in the save.
- **Redis:** only string keys and hash fields can be edited. Other types show a read-only reason.
- **Mongo values:** a whole number typed into a field keeps the field's current type (int, long, double or decimal). A number typed into a field the document does not have is stored as text.
- **Oracle dates:** `DATE` cells cannot be edited in the grid.
- **Sensitive columns:** Action Output does not show the values of columns whose names look like secrets (for example `password`, `token`, `secret`, `key`) in UPDATE log entries.

### When a save cannot finish

- **Another session holds a lock:** the save stops waiting after a short time (about 10 seconds on MySQL/MariaDB and SQL Server, 5 seconds on Oracle). The message says another session may hold the lock, for example an unfinished transaction in another window. Close or finish that transaction and save again.
- **Connection lost or timed out during COMMIT:** the result is **unknown**. The message says so and asks you to check the data before you try again. The rows may already have been saved, so do not assume they were not.
- **Save succeeded, table did not reload (SQL Server):** the message says the save was done and the view could not be refreshed. Refresh the table to see the data.

### Right-click menu

Right-click a cell to view or edit a long value, set it to NULL, undo the change, load or save it as a file, copy or paste a value or a whole row (quoted, plain, with names or tab separated), and change upper and lower case. Click a row number to select rows (**Shift** selects a range).

On MySQL, MariaDB and PostgreSQL the menu can also:

- **Set to function or expression**, for example `NOW()` or `price * 2`. It is saved with your other changes.
- **Delete row**. You confirm a list of the statements first. All selected rows are deleted, or none.

## Running scripts and transactions (PostgreSQL)

- Each database you open in PostgreSQL has its own connection.
- An error inside an open transaction does not drop the connection. The rest of the transaction stays usable, so you can run `ROLLBACK`.
- If the server drops the connection while a transaction is open, the extension warns you that the uncommitted work is gone. The statement that hit the lost connection, and the rest of that run, are not run, and `COMMIT` does not report success. The warning stays until your next statement. Run that statement again and the extension reconnects. Closing the connection yourself clears the warning.
- Without an open transaction, the extension reconnects on its own as before.

## Action Output

The **Action Output** panel sits at the bottom of VS Code, next to Terminal and Problems.

- Each connect, query, table open, and update is logged with its **time**, **action**, **response** and **duration**.
- Failed actions are shown in red.
- Click a row to expand or collapse it. Use **Expand all** / **Collapse all** from the panel's toolbar.
- **Clear** removes the log (DB Connect: Clear Action Output).
- Passwords are hidden in the log, including in `CREATE USER`, `ALTER USER`, `SET PASSWORD`, `IDENTIFIED BY` and similar statements, and inside connection URLs.
- Redis key and field names that look like secrets have their values hidden.

## MongoDB queries

Write one command per statement in a `.mongo` file (or any file set to the MongoDB language):

```js
db.users.find({ active: true }).sort({ created: -1 }).limit(20)
db.users.aggregate([{ $group: { _id: "$country", n: { $sum: 1 } } }])
db.users.insertOne({ name: "Ana" })
db.users.updateOne({ _id: ObjectId("64b7f0c2a1b2c3d4e5f60718") }, { $set: { active: false } })
db.users.deleteOne({ name: "Ana" })
```

Supported commands: `find`, `findOne`, `aggregate`, `countDocuments`, `count`, `distinct`, `insertOne`, `insertMany`, `updateOne`, `updateMany`, `replaceOne`, `deleteOne`, `deleteMany`.

Collection names are passed as plain names, so names with quotes or backslashes are not built into a query string.

## MongoDB auth database

The **Auth database** field appears when Server Type is MongoDB. It defaults to `admin`, which is where most MongoDB users are created.

- New connections use **Auth database** for login. The **Database** field is the database you browse.
- Connections saved before this field existed: if login fails and no Auth database was set, the extension tries `admin` once.

## SSL and certificates

- **Use SSL (recommended)** is on by default for new connections. The server's certificate is checked, and the server name must match the host.
- **Accept a self-signed certificate (the server is not verified)** lets you connect to a test server with a self-signed certificate. Turn it on only for a server you control. Do not use it for production.
- If the certificate is rejected, the error message gets a hint that tells you which option to use.
- Connections saved before certificate checking existed show a warning in the form: the certificate is not checked. Edit the connection and turn on checking, or accept it deliberately.
- Turn **SSL** off for a server without TLS, such as a local test container.
- **Oracle (thin mode):** the self-signed certificate option does not apply to Oracle, and the Oracle connection does not check the certificate.

## SSH tunnel

Use an SSH tunnel when the database is only reachable from a server.

1. In the connect form, tick **Use SSH tunnel**.
2. Fill in the SSH host, port (default 22), and user.
3. Choose one login method:
   - **SSH config, agent or usual keys:** works like `ssh name` in a terminal. Type a name from `~/.ssh/config` as the SSH Host and leave the rest empty. `HostName`, `User`, `Port`, `IdentityFile`, `IdentityAgent`, `ProxyJump` and `Include` are used. `ProxyCommand` and conditions of `Match` are not supported. In a Remote-SSH window, the file on the remote machine is read.
   - **Password:** enter the SSH password.
   - **Key file:** enter the path to the private key (for example `~/.ssh/id_ed25519`), and the passphrase in the password field if the key has one.
4. Set **Host** and **Port** to the database as seen **from the SSH server**.

> **Important:** in the SSH settings, `127.0.0.1` means the **SSH server**, not your computer. If the database runs on the same server, use `127.0.0.1` as the database Host and the database port (for example `3306`).

**Server identity (fingerprint):**

- The first time you connect to an SSH server, VS Code shows its fingerprint (`SHA256:…`) and asks you to compare it with the one your server administrator gave you. Choose **Trust and connect** only if it matches.
- The fingerprint is remembered. If it changes later, the extension asks again and warns you, because someone may be intercepting the connection. Choose **Trust the new identity** only after you have checked it with the server's owner.
- If the server was reinstalled, run **DB Connect: Forget a Trusted SSH Server**. The next connection asks you to confirm the new fingerprint.
- For MySQL/MariaDB, the database certificate's name is checked against the host name you entered. Through an SSH tunnel, this check is not yet tested (see the CHANGELOG).

## Install

Download `db-connect-<version>.vsix` from the [Releases](https://github.com/Iambulldog/db-vscode-extention/releases) page, then install it:

```sh
code --install-extension db-connect-<version>.vsix
```

Or in VS Code: **Extensions** → `…` → **Install from VSIX…**.

The extension is also published on the VS Code Marketplace as `iambulldog.db-connect`. A new version can appear there later than on GitHub.

## Troubleshooting

**`Access denied for user 'root'@'…'`**

The username or password is wrong for that server. Check:

- Open the password field's eye icon and check what you typed. A common cause is an incomplete or old password.
- Copy the password again from the source, for example the `MYSQL_ROOT_PASSWORD` value in `docker-compose.yml`.
- If the password was changed after the container was created, the value in the file may no longer match the database. Use the current password.

**Connection error shows under the server in the sidebar**

The error text appears as a child row. Read it first; it usually names the cause (refused connection, timeout, wrong database name).

**`ECONNREFUSED` or timeout**

- Check the Host and Port.
- If you use an SSH tunnel, remember that `127.0.0.1` means the SSH server (see [SSH tunnel](#ssh-tunnel)).
- Check that the database accepts connections from the SSH server or your computer.

**Certificate error**

- For a server with a valid certificate, keep **Use SSL** on and make sure the Host matches the certificate name.
- For a test server with a self-signed certificate, tick **Accept a self-signed certificate** (see [SSL and certificates](#ssl-and-certificates)).

**SSH: "the server identity was not trusted"**

You chose not to trust the fingerprint, or it changed. Check it with the server's owner, then connect again or forget the old fingerprint.

**Save is waiting, then says a lock is held**

Another session has an open transaction on the same row. Finish or close it in that other window, then save again.

**Save says the result is unknown**

Check the data before you try again. The rows may or may not have been saved.

**Editing is disabled**

The table has no primary key, the key cannot be matched exactly, or the storage engine cannot be used. The grid shows the reason.

**Oracle connects but no tables appear**

Make sure **Database** contains the service name, such as `FREEPDB1`, not the SID or an empty value.

**MongoDB login fails for a connection saved before 0.5.1**

Open the connection and set **Auth database** to `admin` (or the database where the user was created).

**Redis shows keys but cannot edit them**

Only string keys and hash fields can be edited.

## Build from source

```sh
npm install
npm run compile
npx @vscode/vsce package
```

Press **F5** in VS Code to start an Extension Development Host with the extension loaded.

Texts of other languages are in `i18n/<language>.json`, as `"English": "translation"`, and are put in when the extension is packed. A text that is missing there stays English. Run `npm run menus` after a change of a command or a menu.

## Updates

On startup the extension checks GitHub Releases and offers **Update now** when a newer `.vsix` exists.

- Run the check manually with **DB Connect: Check for Updates**.
- Turn off the startup check with the setting `dbConnect.checkForUpdates`.

To publish an update: bump `version` in `package.json`, build the `.vsix`, and create a release whose tag is `vX.Y.Z` with the `.vsix` attached. The publish workflow `.github/workflows/publish.yml` uses Node 22 and `@vscode/vsce` 4.1.1.

## Settings

| Setting | Default | Description |
|---------|---------|-------------|
| `dbConnect.pageSize` | `100` | Rows loaded when opening a table |
| `dbConnect.language` | `en` | `en` English, `th` Thai. Reload the window after a change |
| `dbConnect.checkForUpdates` | `true` | Check GitHub Releases on startup |

## License

MIT. See [LICENSE](LICENSE).

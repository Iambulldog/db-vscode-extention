# DB Connect

VS Code extension: a database client for MySQL, MariaDB, PostgreSQL, SQL Server, Oracle, MongoDB and Redis, with an optional SSH tunnel.

> **Version 0.5.1.** If you use 0.5.0, read the [CHANGELOG](CHANGELOG.md) first: 0.5.0 may have changed the wrong row or the wrong database. The CHANGELOG also lists the features that are not yet tested.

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

- **Sidebar tree:** Connection → Database → Table/Collection → Column. Primary-key columns show a key icon. PostgreSQL shows Databases → Schemas → Tables, Views, Functions and more; Redis keys are grouped by `:`.
- **Connect form:** Name, Group, Server Type, Host, Port, Username, Password, Database, Socket Path, Timeout, SSL, and an optional SSH tunnel. **Test Connection** checks the settings before you save.
- **Secure passwords:** database and SSH passwords are stored in VS Code SecretStorage, never in settings. When editing, leave the password field empty to keep the saved one.
- **Table preview:** click a table to see its first rows (default 100, change with `dbConnect.pageSize`). Change the statement above the rows and press **Cmd/Ctrl+Enter** to filter or sort. Column names, tables and keywords are suggested while you type (**Tab** accepts, **Ctrl+Space** or **Alt+Space** asks). Rows stay editable on MySQL, MariaDB and PostgreSQL while the statement reads `SELECT *` from that table with only `WHERE`, `ORDER BY` or `LIMIT`.
- **New Query:** open an SQL editor and press **Cmd+Enter** (Mac) or **Ctrl+Enter** (Windows/Linux). It runs the selected text, or the whole file if nothing is selected. Statements are split on `;`, skipping semicolons inside strings and comments. The splitter follows each database's rules, for example `GO` batches in SQL Server, `/` ends a PL/SQL block in Oracle, and `$$` bodies in PostgreSQL.
- **Database choice before running:** if a query file has no database selected, the extension asks you to pick one first.
- **Database changes inside a script:** a `USE other_db` (MySQL/MariaDB, SQL Server) or `SELECT n` (Redis) line changes the database for the rest of that run only. The next run starts from the database the window was opened with.
- **Inspector** (ℹ icon on a database or table): tabs with details, columns, indexes, triggers, views, routines, grants, foreign keys, partitions and DDL. All tabs on MySQL/MariaDB; no Events or DDL on PostgreSQL; a short version on SQL Server and Oracle. Row counts are estimates on MySQL and PostgreSQL, so large tables open quickly.
- **Table and schema editor** (🔧 icon, MySQL/MariaDB): change columns, types, keys, defaults, order, comments and table options in a form. The `ALTER TABLE` statement is shown before you confirm it. A column that uses an option the form cannot keep is locked, and nothing runs if the table changed after you opened it. Foreign keys and indexes over several columns are not edited here.
- **Alter Table script** (🔧 icon, PostgreSQL, SQL Server, Oracle): opens a new SQL file with commented example statements. Nothing runs until you remove the `--`, select the statement and press **Cmd+Enter**.
- **Redis keys** (click a key, or ℹ on a database): browse keys as a tree, filter by name or type, add, edit, rename and delete keys and entries, and set a time limit. Deleting a group deletes the keys listed in it, after you confirm. Binary values are read-only.
- **MongoDB documents** (click a collection): filter, sort and page through documents; add, edit, clone and delete them; update or delete everything that matches a filter; export to JSON. Further tabs run an aggregation, analyze the schema, and manage indexes and the validation rule. Number types (Int32, Long, Double) are kept when you save.
- **Copy Name** (right-click a table): copies the table name.
- **Edit table data:** see [Editing rows](#editing-rows).
- **Action Output** panel: see [Action Output](#action-output).
- **Update check:** on startup the extension checks GitHub Releases for a newer version (see [Updates](#updates)).

## Editing rows

1. Open a table from the sidebar.
2. Double-click a cell and type the new value.
3. Right-click a cell and choose **Set NULL** to store `NULL`.
4. Changed cells turn green. Nothing is written yet.
5. Press **Apply N changes…** and confirm in the dialog. Press **Discard** (or Esc) to drop the pending changes.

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

## Updates

On startup the extension checks GitHub Releases and offers **Update now** when a newer `.vsix` exists.

- Run the check manually with **DB Connect: Check for Updates**.
- Turn off the startup check with the setting `dbConnect.checkForUpdates`.

To publish an update: bump `version` in `package.json`, build the `.vsix`, and create a release whose tag is `vX.Y.Z` with the `.vsix` attached. The publish workflow `.github/workflows/publish.yml` uses Node 22 and `@vscode/vsce` 4.1.1.

## Settings

| Setting | Default | Description |
|---------|---------|-------------|
| `dbConnect.pageSize` | `100` | Rows loaded when opening a table |
| `dbConnect.checkForUpdates` | `true` | Check GitHub Releases on startup |

## License

MIT. See [LICENSE](LICENSE).

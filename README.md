# DB Connect

VS Code extension: database client for MySQL, MariaDB, PostgreSQL, SQL Server, Oracle, MongoDB and Redis, with optional SSH tunnel.

## Features
- Sidebar tree: Connection → Database → Table/Collection → Column
- Connect form with Test Connection; passwords (DB and SSH) stored in VS Code SecretStorage
- Click a table to preview rows; New Query + Cmd/Ctrl+Enter to run
- SQL Server (port 1433), Oracle (port 1521; put the service name, e.g. `FREEPDB1`, in Database; no Oracle client needed), Redis (port 6379; Database is the index, run commands such as `GET key` in a `.redis` file)
- Edit table data in the grid: double-click a cell, change it, right-click to set NULL, then press **Apply** and confirm. Nothing is written before you confirm. Needs a primary key (Redis: string and hash keys).
- **Action Output** panel (bottom panel): every connect, query and update with time, response and duration; click a row to expand it.
- MongoDB shell-style queries: `db.coll.find({...}).sort({...}).limit(n)`, aggregate, insert/update/delete, or a JSON command

## Install
Download `db-connect-*.vsix` from the Releases page, then:

    code --install-extension db-connect-0.5.0.vsix

## Build from source
    npm install
    npm run compile
    npx @vscode/vsce package

Press F5 in VS Code to debug.

## Updates
On startup the extension checks GitHub Releases and offers "Update now" when a newer `.vsix` exists
(command: "DB Connect: Check for Updates"; disable with setting `dbConnect.checkForUpdates`).
To publish an update: bump `version` in `package.json`, build the `.vsix`, and create a release whose tag is `vX.Y.Z` with the `.vsix` attached.

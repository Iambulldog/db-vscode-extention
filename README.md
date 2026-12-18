# DB Connect

VS Code extension: database client for MySQL, MariaDB, PostgreSQL and MongoDB, with optional SSH tunnel.

## Features
- Sidebar tree: Connection → Database → Table/Collection → Column
- Connect form with Test Connection; passwords (DB and SSH) stored in VS Code SecretStorage
- Click a table to preview rows; New Query + Cmd/Ctrl+Enter to run
- MongoDB shell-style queries: `db.coll.find({...}).sort({...}).limit(n)`, aggregate, insert/update/delete, or a JSON command

## Install
Download `db-connect-*.vsix` from the Releases page, then:

    code --install-extension db-connect-0.3.1.vsix

## Build from source
    npm install
    npm run compile
    npx @vscode/vsce package

Press F5 in VS Code to debug.

## Updates
On startup the extension checks GitHub Releases and offers "Update now" when a newer `.vsix` exists
(command: "DB Connect: Check for Updates"; disable with setting `dbConnect.checkForUpdates`).
To publish an update: bump `version` in `package.json`, build the `.vsix`, and create a release whose tag is `vX.Y.Z` with the `.vsix` attached.

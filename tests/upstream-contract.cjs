'use strict';
// Check only the public surface of the pinned host source; never start the
// host, install its dependencies or send monitoring notifications.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = process.env.FM_DX_WEBSERVER_DIR;
if (!root) throw new Error('FM_DX_WEBSERVER_DIR is required');
const source = name => fs.readFileSync(path.join(root, name), 'utf8');
const api = source('server/plugins_api.js');
for (const name of ['getPluginsWss', 'sendPrivilegedCommand']) {
  assert.match(api, new RegExp('\\b' + name + '\\b'));
}
assert.match(source('server/datahandler.js'), /module\.exports\s*=\s*\{[^}]*\bdataToSend\b/s);
assert.match(source('server/server_config.js'), /module\.exports\s*=\s*\{[^}]*\bserverConfig\b/s);
assert.match(source('server/stream/3las.server.js'), /get Server\s*\(\)/);
const pkg = JSON.parse(source('package.json'));
assert.equal(pkg.version, '1.4.2');
console.log('Pinned host static API surface present; ws declared by host:', pkg.dependencies.ws);

'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { validatePath } = require('./guard');

function statePath(config, workspace, relative) {
  return validatePath(config, workspace, '.dsh-pro/' + relative, true).abs;
}

function writeState(config, workspace, relative, text) {
  const file = statePath(config, workspace, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const scratch = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(scratch, text, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(scratch, file);
  } finally {
    try { fs.unlinkSync(scratch); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
}

function readState(config, workspace, relative, maxBytes = 8 * 1024 * 1024) {
  const file = statePath(config, workspace, relative);
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('本地任务记录大小无效');
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

module.exports = { statePath, writeState, readState };

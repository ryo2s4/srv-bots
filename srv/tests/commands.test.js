'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SlashCommandBuilder } = require('discord.js');
const { commands, commandData } = require('../src/commands');

test('commandData registers 7 valid Discord commands including ryouko2s-watch', () => {
  const data = commandData();
  assert.equal(data.length, 7);
  assert.equal(commands.length, 7);
  const names = data.map((c) => c.name);
  assert.deepEqual(names, ['status', 'mc', 'console', 'backup', 'bots', 'control', 'ryouko2s-watch']);
  for (const cmd of data) {
    assert.match(cmd.name, /^[a-z0-9_-]{1,32}$/);
    assert.ok(cmd.description && cmd.description.length <= 100);
    assert.equal(cmd.dm_permission, false);
  }
  const watch = data.find((c) => c.name === 'ryouko2s-watch');
  assert.equal(watch.type, 1);
  assert.match(watch.description, /ryouko2s\.watch link/);
});

test('Discord rejects dotted slash command names, so ryouko2s.watch must use a hyphen', () => {
  assert.throws(() => new SlashCommandBuilder().setName('ryouko2s.watch').setDescription('test'), /Invalid string format/);
  assert.doesNotThrow(() => new SlashCommandBuilder().setName('ryouko2s-watch').setDescription('test'));
});

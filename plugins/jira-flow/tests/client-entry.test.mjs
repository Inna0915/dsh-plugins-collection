import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { parseHTML } from 'linkedom';

test('DSH client registers its main panel and native sidebar panellist entry', async () => {
  const source = await readFile(new URL('../dist/client.js', import.meta.url), 'utf8');
  const { window, document } = parseHTML('<html><head></head><body></body></html>');
  let definition;
  window.__ModuleLoader__ = {
    load(value) {
      definition = value;
    },
  };
  vm.runInNewContext(source, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    MutationObserver: window.MutationObserver,
    requestAnimationFrame: (callback) => setTimeout(callback, 0),
    cancelAnimationFrame: clearTimeout,
    console,
    setTimeout,
    clearTimeout,
    fetch: globalThis.fetch,
    Date,
    Math,
    URL,
  });
  assert.equal(definition.id, 'dsh-jira-flow');
  const client = definition.factory((name) => {
    if (name === 'react') return React;
    if (name === 'react/jsx-runtime') return jsxRuntime;
    if (name === 'react-dom') return { flushSync: (callback) => callback() };
    throw new Error('unexpected client module: ' + name);
  });

  const registrations = [];
  const cleanups = [];
  client.apply({
    effect(effect) {
      const dispose = effect();
      if (dispose) cleanups.push(dispose);
    },
    layout: { selectPanel() {} },
    sidebarRight: {},
    sidebarRightTabs: { register: () => () => {} },
    uiSession: {},
    slots: {
      inject(_name, install) {
        const dispose = install();
        if (dispose) cleanups.push(dispose);
      },
      register(options, component) {
        registrations.push({ options, component });
        return () => {};
      },
    },
  });

  assert.equal(registrations.some(({ options }) => options.name === 'sidebar.footer.action'), false);
  const main = registrations.find(({ options }) => options.name === 'main');
  assert.equal(main.options.key, 'jira-flow');
  assert.equal(main.options.label, '任务看板');
  const entry = registrations.find(({ options }) => options.name === 'sidebar.panellist');
  assert.equal(entry.options.id, 'jira-flow');
  assert.equal(entry.options.order, 40);
  assert.equal(entry.options.label, '任务看板');
  const icon = entry.component({ size: 16, active: false });
  assert.equal(icon.type, 'svg');
  assert.equal(icon.props.width, 16);
  for (const cleanup of cleanups.reverse()) cleanup?.();
});

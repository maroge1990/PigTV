'use strict';
// #501: Settings › Recording opened twice while /api/settings is slow: only the latest answer fills the form.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { webSource } = require('./helpers/webSource');

function harness() {
    const answers = [], fields = {}, phases = [], states = [];
    const context = vm.createContext({
        console: { ...console, error() {} },
        document: { getElementById: (id) => (fields[id] ||= { value: '', checked: false, innerHTML: '' }) },
        API: { settings: { get: () => new Promise((resolve, reject) => answers.push({ resolve, reject })) } },
        UI: { setState: (el, kind) => states.push(kind) },
        SettingsPage: { lockPanel: (panel, phase) => phases.push(phase) }
    });
    vm.runInContext(`${webSource('js/pages/settings/Recording.js')}\nthis.RecordingSettings = RecordingSettings;`, context);
    return { panel: new context.RecordingSettings({}), answers, fields, phases, states };
}

test('#501: an answer to an earlier load never fills the form over a later one', async () => {
    const h = harness();
    const first = h.panel.loadRecordingSettings(), second = h.panel.loadRecordingSettings();
    h.answers[1].resolve({ defaultPreBufferMin: 2 });
    await second;
    h.fields['dvr-setting-pre'].value = 7; // typed once the panel unlocked
    h.answers[0].resolve({ defaultPreBufferMin: 1 });
    await first;
    assert.equal(h.fields['dvr-setting-pre'].value, 7);
});

test('#501: an earlier load neither unlocks the panel nor says it failed while a later one is out', async () => {
    const h = harness();
    const first = h.panel.loadRecordingSettings();
    h.panel.loadRecordingSettings();
    h.answers[0].reject(new Error('slow'));
    await first;
    assert.deepEqual(h.phases, ['loading', 'loading']);
    assert.ok(!h.states.includes('error'));
});
